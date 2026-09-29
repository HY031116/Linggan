// @ts-check

/**
 * This file is a compile-only probe for the renderer IPC contract. It is not loaded by the app.
 * @param {string} projectId
 */
/* exported readDocumentTitles */
async function readDocumentTitles(projectId) {
  const result = await window.api.document.list(projectId);
  if (!result.success) return result.error;
  return result.data.map((document) => document.title);
}

// @ts-expect-error A project ID is a string on the public preload API.
window.api.document.list(42);

// @ts-expect-error Request IDs must be strings when provided.
window.api.chat.stream('message', 'project', 'conversation', null, 42);

window.api.chat.stream('message', 'project', 'conversation', null, 'request-1');

window.api.chat.onStreamDone((event) => {
  // @ts-expect-error Document IDs are represented as strings.
  event.createdDocId = 7;
});
