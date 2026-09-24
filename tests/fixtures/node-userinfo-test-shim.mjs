import os from 'node:os';

try {
  os.userInfo();
} catch {
  os.userInfo = () => ({
    uid: -1,
    gid: -1,
    username: 'linggan-test',
    homedir: os.tmpdir(),
    shell: null,
  });
}

