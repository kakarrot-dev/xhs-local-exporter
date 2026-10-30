const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'content', 'processors', 'note-detail.js'), 'utf8');
const context = vm.createContext({ DataProcessor: class {}, fixUrl: url => url || '' });
vm.runInContext(source + '\nthis.processor = new NoteDetailProcessor();', context);

test('detail availability distinguishes legitimate empty fields from missing fields', () => {
  const notes = context.processor.parse({ data: { items: [
    { id: 'a', note_card: { type: 'normal', desc: '', image_list: [] } },
    { id: 'b', note_card: { type: 'video', description: '', imageList: [] } },
    { id: 'c', note_card: { type: 'normal' } },
    { id: 'd', note_card: { type: 'normal', desc: '正文', image_list: [{}] } },
  ] } });
  const status = notes.map(note => [note.detailAvailability.description, note.detailAvailability.images]);
  assert.deepEqual(JSON.parse(JSON.stringify(status)), [[true, true], [true, true], [false, false], [true, false]]);
});
