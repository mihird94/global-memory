// Run with node tests/board-draft.cjs. No Electron or network required.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const controls = {};
function control() {
  return {
    handlers: {}, value: '', addEventListener(event, fn) { this.handlers[event] = fn; },
    replaceChildren() {}, querySelectorAll() { return []; }, focus() {}, reset() {
      for (const field of Object.values(this.elements)) field.value = '';
    },
  };
}
const $ = id => controls[id] ??= control();
const form = $('board-reply-form');
form.elements = Object.fromEntries('message author to status kind reply_to'.split(' ').map(k => [k, control()]));
function FormData(f) {
  return Object.entries(f.elements).map(([key, field]) => [key, field.value]);
}
const sent = [];
let post;
const bridge = { async request(method, args) {
  sent.push({ method, ...args });
  if (method === 'board_post') return post;
  if (method === 'board_read') return thread(14);
}};
const ctx = vm.createContext({ $, element: control, FormData, Option: function(){}, bridge,
  state: {view:'board'}, notify() {} });
const source = fs.readFileSync(require.resolve('../desktop/board.js'), 'utf8');
vm.runInContext(source + '\nrefreshBoard = async () => {}; board.author = "worker";', ctx);
function thread(revision) {
  return { id: 1, revision, posts: [], actions: [], kind:'assignment', supervisor:'lead', assignee:'worker' };
}
function edit(text) {
  form.elements.message.value = text;
  form.handlers.input();
}
const submit = () => form.handlers.submit({ preventDefault() {}, currentTarget: form });
async function run() {
  ctx.renderAssignment(thread(10));
  edit('draft');
  ctx.renderAssignment(thread(11));
  await submit();
  assert.equal(sent.length, 0);
  assert.equal($('board-post').disabled, true);
  assert.equal(form.elements.message.value, 'draft');
  $('board-draft-review').handlers.click();
  let resolve;
  post = new Promise(done => { resolve = done; });
  const pending = submit();
  await submit();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].expected_revision, 11);
  edit('edited during submit');
  ctx.renderAssignment(thread(12));
  resolve();
  await pending;
  assert.equal(form.elements.message.value, 'edited during submit');
  assert.equal($('board-post').disabled, true);
  $('board-draft-review').handlers.click();
  post = Promise.reject(new Error('Thread changed'));
  await submit();
  assert.equal($('board-post').disabled, true);
  assert.equal(form.elements.message.value, 'edited during submit');
  const ack = $('board-ack-btn').handlers.click();
  ctx.renderAssignment(thread(15));
  await ack;
  assert.equal(sent.at(-1).up_to_post_id, 14);
  $('board-draft-review').handlers.click();
  post = Promise.resolve();
  await submit();
  assert.equal(sent.at(-1).expected_revision, 15);
  assert.equal(form.elements.message.value, '');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
