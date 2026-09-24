import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import net from 'node:net';
import WebSocket from 'ws';

const root = process.cwd();
const electronPath = path.join(
  root,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron',
);
const packagedPath = process.env.LINGGAN_C1_PACKAGED_EXE;
const packagedMode = Boolean(packagedPath);
const offlineMode = process.env.LINGGAN_C1_OFFLINE === '1';
const ciNoSandbox = process.env.LINGGAN_C1_NO_SANDBOX === '1';
const sourceDataDir = process.env.LINGGAN_C1_SOURCE_DATA_DIR
  ? path.resolve(process.env.LINGGAN_C1_SOURCE_DATA_DIR)
  : undefined;
const screenshotDir = process.env.LINGGAN_C1_SCREENSHOT_DIR
  ? path.resolve(process.env.LINGGAN_C1_SCREENSHOT_DIR)
  : undefined;
if (screenshotDir) {
  if (!fs.existsSync(screenshotDir) || !fs.statSync(screenshotDir).isDirectory()) {
    throw new Error('LINGGAN_C1_SCREENSHOT_DIR must name an existing directory.');
  }
  const relativeScreenshotDir = path.relative(
    fs.realpathSync(root),
    fs.realpathSync(screenshotDir),
  );
  if (
    relativeScreenshotDir === '..' ||
    relativeScreenshotDir.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeScreenshotDir)
  ) {
    throw new Error('LINGGAN_C1_SCREENSHOT_DIR must be within the workspace.');
  }
}
const executablePath = packagedMode ? path.resolve(packagedPath) : electronPath;
const runCount = Number(process.env.LINGGAN_C1_RUNS || 5);
const timeoutMs = Number(process.env.LINGGAN_C1_TIMEOUT_MS || 20_000);

if (ciNoSandbox && (process.platform !== 'linux' || process.env.CI !== 'true'))
  throw new Error('LINGGAN_C1_NO_SANDBOX is limited to Linux CI smoke runs.');
if (process.platform !== 'win32' && process.platform !== 'linux')
  throw new Error('This measurement currently targets Windows and Linux.');
if (!fs.existsSync(executablePath))
  throw new Error(`Electron executable not found: ${executablePath}`);
if (!Number.isInteger(runCount) || runCount < 1 || runCount > 10)
  throw new Error('LINGGAN_C1_RUNS must be an integer from 1 to 10.');
if (sourceDataDir && fs.realpathSync(sourceDataDir) !== fs.realpathSync(path.join(root, 'data'))) {
  throw new Error('LINGGAN_C1_SOURCE_DATA_DIR must be this workspace’s data directory.');
}

function copyIsolatedDataSnapshot(targetRoot) {
  if (!sourceDataDir) return undefined;
  const databaseSource = path.join(sourceDataDir, 'linggan.db');
  if (!fs.lstatSync(databaseSource).isFile())
    throw new Error('Source database is not a regular file.');
  fs.mkdirSync(targetRoot, { recursive: true });
  const databaseBytes = fs.statSync(databaseSource).size;
  fs.copyFileSync(databaseSource, path.join(targetRoot, 'linggan.db'));
  let projectFiles = 0;
  let projectBytes = 0;
  function copyDirectory(source, target) {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const sourcePath = path.join(source, entry.name);
      const targetPath = path.join(target, entry.name);
      if (entry.isSymbolicLink())
        throw new Error('Refusing a linked project file in the source snapshot.');
      if (entry.isDirectory()) copyDirectory(sourcePath, targetPath);
      else if (entry.isFile()) {
        projectFiles++;
        projectBytes += fs.statSync(sourcePath).size;
        fs.copyFileSync(sourcePath, targetPath);
      } else throw new Error('Refusing a non-regular project file in the source snapshot.');
    }
  }
  const projectsSource = path.join(sourceDataDir, 'projects');
  if (fs.existsSync(projectsSource)) {
    if (!fs.lstatSync(projectsSource).isDirectory())
      throw new Error('Source projects path is not a directory.');
    copyDirectory(projectsSource, path.join(targetRoot, 'projects'));
  }
  return { databaseBytes, projectFiles, projectBytes, configCopied: false };
}

async function getFreePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a local port.');
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function findPageViaBrowserTarget(port, deadline) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(Math.max(1, deadline - performance.now())),
    });
    if (!response.ok) return undefined;
    const version = await response.json();
    if (!version.webSocketDebuggerUrl) return undefined;
    return await new Promise((resolve) => {
      const socket = new WebSocket(version.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        socket.close();
        resolve(undefined);
      }, Math.max(1, deadline - performance.now()));
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ id: 1, method: 'Target.getTargets' }));
      });
      socket.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (message.id !== 1) return;
        clearTimeout(timer);
        socket.close();
        const target = message.result?.targetInfos?.find(
          (item) => item.type === 'page' && item.url.includes('index.html'),
        );
        resolve(
          target
            ? {
                ...target,
                webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${target.targetId}`,
              }
            : undefined,
        );
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        resolve(undefined);
      }, { once: true });
    });
  } catch {
    return undefined;
  }
}

async function waitForPage(port, child, deadline, readActivePort = () => port) {
  let lastTargets = [];
  let attempts = 0;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Electron exited early with code ${child.exitCode}.`);
    try {
      const activePort = readActivePort();
      const response = await fetch(`http://127.0.0.1:${activePort}/json/list`, {
        signal: AbortSignal.timeout(Math.max(1, deadline - performance.now())),
      });
      if (response.ok) {
        const targets = await response.json();
        lastTargets = targets;
        const page = targets.find(
          (target) => target.type === 'page' && target.url.includes('index.html'),
        );
        if (page?.webSocketDebuggerUrl) return page;
        attempts++;
        if (targets.length === 0 && attempts % 10 === 0) {
          const pageViaBrowser = await findPageViaBrowserTarget(activePort, deadline);
          if (pageViaBrowser) return pageViaBrowser;
        }
      }
    } catch {
      // The debugging server is not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `Timed out waiting for the renderer debugging target on port ${readActivePort()}. Last targets: ` +
      JSON.stringify(lastTargets),
  );
}

function connectCdp(url, child, deadline) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    let nextId = 0;
    let isOpen = false;
    const rejectPending = (error) => {
      for (const [id, request] of pending) {
        clearTimeout(request.timer);
        pending.delete(id);
        request.reject(error);
      }
    };
    const timer = setTimeout(
      () => {
        socket.close();
        reject(new Error('Timed out connecting to renderer CDP.'));
      },
      Math.max(1, deadline - performance.now()),
    );
    socket.addEventListener(
      'open',
      () => {
        isOpen = true;
        clearTimeout(timer);
        const cdp = {
          command(method, params = {}) {
            const id = ++nextId;
            return new Promise((resolveCommand, rejectCommand) => {
              const timeout = Math.max(1, deadline - performance.now());
              const commandTimer = setTimeout(() => {
                pending.delete(id);
                rejectCommand(new Error(`Timed out waiting for renderer CDP command: ${method}.`));
              }, timeout);
              pending.set(id, {
                resolve: resolveCommand,
                reject: rejectCommand,
                timer: commandTimer,
              });
              socket.send(JSON.stringify({ id, method, params }), (error) => {
                if (!error) return;
                const request = pending.get(id);
                if (!request) return;
                pending.delete(id);
                clearTimeout(request.timer);
                request.reject(error);
              });
            });
          },
          close() {
            socket.close();
          },
        };
        resolve(cdp);
      },
      { once: true },
    );
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof message.id !== 'number') return;
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message));
      else request.resolve(message.result);
    });
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      const error = new Error(`Renderer CDP connection failed (pid ${child.pid}).`);
      rejectPending(error);
      if (!isOpen) reject(error);
    });
    socket.addEventListener('close', () => {
      clearTimeout(timer);
      rejectPending(new Error(`Renderer CDP connection closed (pid ${child.pid}).`));
    });
  });
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 2_000))]);
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      await once(killer, 'exit');
    } else {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
  }
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const samples = [];
for (let index = 0; index < runCount; index++) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'linggan-electron-c1-'));
  if (path.dirname(path.resolve(tempRoot)) !== path.resolve(os.tmpdir()))
    throw new Error('Refusing to use a data directory outside the OS temp root.');
  const appDataRoot = path.join(tempRoot, 'appdata');
  const localAppDataRoot = path.join(tempRoot, 'localappdata');
  const userProfileRoot = path.join(tempRoot, 'profile');
  const electronUserDataRoot = path.join(tempRoot, 'electron-user-data');
  fs.mkdirSync(appDataRoot);
  fs.mkdirSync(localAppDataRoot);
  fs.mkdirSync(userProfileRoot);
  fs.mkdirSync(electronUserDataRoot);
  let dataSnapshot;
  try {
    dataSnapshot = copyIsolatedDataSnapshot(packagedMode ? electronUserDataRoot : tempRoot);
  } catch (error) {
    if (path.dirname(path.resolve(tempRoot)) !== path.resolve(os.tmpdir())) {
      throw new Error('Refusing to remove a data snapshot outside the OS temp root.', {
        cause: error,
      });
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
    throw error;
  }
  const port = await getFreePort();
  const args = packagedMode
    ? [`--remote-debugging-port=${port}`, `--user-data-dir=${electronUserDataRoot}`]
    : process.platform === 'linux'
      ? [`--remote-debugging-port=${port}`, '.']
      : ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, '.'];
  if (ciNoSandbox) args.unshift('--no-sandbox');
  if (offlineMode) args.unshift('--host-resolver-rules=MAP * ~NOTFOUND');
  const child = spawn(executablePath, args, {
    cwd: root,
    windowsHide: !packagedMode,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(packagedMode
        ? {
            APPDATA: appDataRoot,
            LOCALAPPDATA: localAppDataRoot,
            USERPROFILE: userProfileRoot,
          }
        : { LINGGAN_TEST_DATA_DIR: tempRoot }),
      LLM_API_KEY: '',
      LLM_BASE_URL: '',
      LLM_MODEL: '',
      TAVILY_API_KEY: '',
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
  });
  let electronOutput = '';
  const captureElectronOutput = (chunk) => {
    electronOutput = (electronOutput + String(chunk)).slice(-4_000);
  };
  child.stdout?.on('data', captureElectronOutput);
  child.stderr?.on('data', captureElectronOutput);
  const startedAt = performance.now();
  let cdp;
  try {
    const deadline = startedAt + timeoutMs;
    const page = await waitForPage(port, child, deadline, () => {
      const actualPort = electronOutput.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1];
      return actualPort ? Number(actualPort) : port;
    });
    cdp = await connectCdp(page.webSocketDebuggerUrl, child, deadline);
    await cdp.command('Performance.enable');
    await cdp.command('Page.enable');
    let paintMs;
    let debugState;
    while (performance.now() < deadline) {
      const evaluated = await cdp.command('Runtime.evaluate', {
        expression:
          '({ readyState: document.readyState, href: location.href, paints: performance.getEntriesByType("paint").map((entry) => ({ name: entry.name, startTime: entry.startTime })) })',
        returnByValue: true,
      });
      debugState = evaluated.result?.value;
      const firstContentfulPaint = debugState?.paints?.find(
        (entry) => entry.name === 'first-contentful-paint',
      );
      if (firstContentfulPaint) {
        paintMs = firstContentfulPaint.startTime;
        break;
      }
      const { metrics } = await cdp.command('Performance.getMetrics');
      const byName = new Map(metrics.map((metric) => [metric.name, metric.value]));
      const fcp = byName.get('FirstContentfulPaint');
      const navigationStart = byName.get('NavigationStart');
      if (fcp && navigationStart) {
        paintMs = (fcp - navigationStart) * 1_000;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (paintMs === undefined)
      throw new Error(
        `FirstContentfulPaint was not reported before timeout: ${JSON.stringify(debugState)}`,
      );
    const observedFcpMs = Number((performance.now() - startedAt).toFixed(1));
    const screenshot = await cdp.command('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    });
    if (!screenshot.data || screenshot.data.length < 100)
      throw new Error('Renderer screenshot was empty.');
    let offlineCheck;
    if (offlineMode) {
      for (let attempt = 0; attempt < 40; attempt++) {
        const evaluated = await cdp.command('Runtime.evaluate', {
          expression:
            '({ readyState: document.readyState, lucideLoaded: typeof window.lucide !== "undefined", markedLoaded: typeof window.marked !== "undefined", highlightLoaded: typeof window.hljs !== "undefined", purifyLoaded: typeof window.DOMPurify !== "undefined", iconCount: document.querySelectorAll("svg.lucide").length, remoteElements: [...document.querySelectorAll("script[src], link[href]")].filter((element) => /^https?:/i.test(element.src || element.href)).length, remoteResources: performance.getEntriesByType("resource").filter((entry) => /^https?:/i.test(entry.name)).length })',
          returnByValue: true,
        });
        offlineCheck = evaluated.result?.value;
        if (offlineCheck?.readyState === 'complete' && offlineCheck.iconCount > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (
        !offlineCheck?.lucideLoaded ||
        !offlineCheck.markedLoaded ||
        !offlineCheck.highlightLoaded ||
        !offlineCheck.purifyLoaded ||
        offlineCheck.iconCount === 0 ||
        offlineCheck.remoteElements !== 0 ||
        offlineCheck.remoteResources !== 0
      ) {
        throw new Error('Offline packaged renderer smoke failed: ' + JSON.stringify(offlineCheck));
      }
    }
    let projectListCount;
    let projectListReadyMs;
    if (dataSnapshot) {
      for (let attempt = 0; attempt < 80; attempt++) {
        const evaluated = await cdp.command('Runtime.evaluate', {
          expression:
            'document.querySelectorAll("#dropdownProjectList .dropdown-project-item").length',
          returnByValue: true,
        });
        projectListCount = evaluated.result?.value;
        if (projectListCount > 0) {
          projectListReadyMs = Number((performance.now() - startedAt).toFixed(1));
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!projectListCount)
        throw new Error('Isolated source snapshot did not load a project list.');
    }
    const screenshotPath = screenshotDir
      ? path.join(screenshotDir, `c1-${Date.now()}-${index + 1}.png`)
      : undefined;
    if (screenshotPath) {
      fs.writeFileSync(screenshotPath, Buffer.from(screenshot.data, 'base64'));
    }
    samples.push({
      ...(screenshotPath ? { screenshotPath } : {}),
      run: index + 1,
      processToObservedFcpMs: observedFcpMs,
      navigationToFcpMs: Number(paintMs.toFixed(1)),
      screenshotBytes: Buffer.byteLength(screenshot.data, 'base64'),
      headless: !packagedMode,
      ...(dataSnapshot ? { dataSnapshot, projectListCount, projectListReadyMs } : {}),
      ...(offlineMode ? { offlineCheck } : {}),
    });
  } catch (error) {
    if (!dataSnapshot && electronOutput.trim()) {
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}\nElectron output: ${electronOutput.trim()}`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    cdp?.close();
    await stopChild(child);
    const resolvedTempRoot = path.resolve(tempRoot);
    if (
      path.dirname(resolvedTempRoot) !== path.resolve(os.tmpdir()) ||
      !path.basename(resolvedTempRoot).startsWith('linggan-electron-c1-')
    ) {
      throw new Error('Refusing to remove a path outside this run’s isolated temp directory.');
    }
    fs.rmSync(resolvedTempRoot, { recursive: true, force: true });
  }
}

const observed = samples.map((sample) => sample.processToObservedFcpMs);
const navPaint = samples.map((sample) => sample.navigationToFcpMs);
const projectReady = samples
  .filter((sample) => sample.projectListReadyMs !== undefined)
  .map((sample) => sample.projectListReadyMs);
process.stdout.write(
  `${JSON.stringify(
    {
      environment: {
        platform: process.platform,
        osRelease: os.release(),
        node: process.version,
        electron: JSON.parse(
          fs.readFileSync(path.join(root, 'node_modules/electron/package.json'), 'utf8'),
        ).version,
        runs: runCount,
        mode: packagedMode
          ? 'visible packaged app; isolated APPDATA/LOCALAPPDATA/USERPROFILE per process; no model/network calls'
          : 'Electron renderer; fresh isolated data directory per process; no model/network calls',
        offlineMode,
        executablePath,
      },
      summary: {
        processToObservedFcpMs: {
          p50: Number(percentile(observed, 50).toFixed(1)),
          p95: Number(percentile(observed, 95).toFixed(1)),
        },
        navigationToFcpMs: {
          p50: Number(percentile(navPaint, 50).toFixed(1)),
          p95: Number(percentile(navPaint, 95).toFixed(1)),
        },
        ...(projectReady.length
          ? {
              projectListReadyMs: {
                p50: Number(percentile(projectReady, 50).toFixed(1)),
                p95: Number(percentile(projectReady, 95).toFixed(1)),
              },
            }
          : {}),
      },
      samples,
    },
    null,
    2,
  )}\n`,
);

