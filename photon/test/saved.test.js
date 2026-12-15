import assert from 'node:assert/strict';
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { createFileSaver, SAVED_DIR, savedName } from '../lib/saved.js';

/** A host's workspaces seam over a temporary directory, as the daemon hands it to plugins. */
const workspacesIn = (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'photon-ws-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const forAgent = (agentId) => path.join(root, agentId, 'workspace');
  return {
    root,
    workspaces: {
      forAgent,
      prepare: (agentId) => {
        mkdirSync(forAgent(agentId), { recursive: true, mode: 0o700 });
        return forAgent(agentId);
      },
    },
  };
};

test('a file is saved under the agent workspace in attachments/photon, owner-only, and its absolute path is returned', async (t) => {
  const { root, workspaces } = workspacesIn(t);
  const save = createFileSaver({ workspaces, now: () => 1_000 });
  const at = await save('ava', { id: 'att-1', name: 'IMG_1.PNG', bytes: Buffer.from('png bytes') });
  assert.equal(path.dirname(at), path.join(root, 'ava', 'workspace', SAVED_DIR));
  assert.ok(path.basename(at).endsWith('-IMG_1.PNG'));
  assert.deepEqual(readFileSync(at), Buffer.from('png bytes'));
  assert.equal(lstatSync(at).mode & 0o777, 0o600);
  assert.equal(lstatSync(path.dirname(at)).mode & 0o777, 0o700);
});

test("a file's name can't leave the directory: separators, dot-dot and odd characters are replaced, and no name is 'attachment'", () => {
  assert.equal(savedName({ id: 'a/b', name: '../../etc/passwd' }, 0), '0-ab-passwd');
  assert.equal(savedName({ id: 'x', name: 'my photo (1).jpg' }, 35), 'z-x-my_photo_1_.jpg');
  assert.equal(savedName({ id: 'x', name: '.hidden' }, 0), '0-x-hidden');
  assert.equal(savedName({ name: '' }, 0), '0-attachment');
  assert.equal(savedName({ id: 'x', name: 'a\u0000b\nc.txt' }, 0), '0-x-a_b_c.txt');
  assert.ok(savedName({ id: 'x', name: `${'a'.repeat(300)}.png` }, 0).length <= 160);
});

test('the same photo sent in two texts is saved twice, never over the first', async (t) => {
  const { workspaces } = workspacesIn(t);
  let clock = 0;
  const save = createFileSaver({ workspaces, now: () => clock });
  const first = await save('ava', { id: 'a', name: 'IMG_1.PNG', bytes: Buffer.from('one') });
  clock += 1;
  const second = await save('ava', { id: 'b', name: 'IMG_1.PNG', bytes: Buffer.from('two') });
  assert.notEqual(first, second);
  assert.deepEqual(readFileSync(first), Buffer.from('one'));
  assert.deepEqual(readFileSync(second), Buffer.from('two'));
});

test('a name already taken in the same millisecond fails the save rather than writing over it', async (t) => {
  const { workspaces } = workspacesIn(t);
  const save = createFileSaver({ workspaces, now: () => 0 });
  const first = await save('ava', { name: 'IMG_1.PNG', bytes: Buffer.from('one') });
  await assert.rejects(save('ava', { name: 'IMG_1.PNG', bytes: Buffer.from('two') }), /EEXIST/);
  assert.deepEqual(readFileSync(first), Buffer.from('one'));
});

test('the same attachment read again, after a restart or a second delivery, answers its first save rather than making a copy', async (t) => {
  const { workspaces } = workspacesIn(t);
  let clock = 0;
  const save = createFileSaver({ workspaces, now: () => clock++ });
  const first = await save('ava', { id: 'att-9', name: 'IMG_1.PNG', bytes: Buffer.from('one') });
  const again = await save('ava', { id: 'att-9', name: 'IMG_1.PNG', bytes: Buffer.from('one') });
  assert.equal(again, first);
  assert.equal(readdirSync(path.dirname(first)).length, 1);
  // An id that only starts the same is another attachment.
  const other = await save('ava', { id: 'att-99', name: 'IMG_1.PNG', bytes: Buffer.from('two') });
  assert.notEqual(other, first);
});

test('a link planted at attachments or attachments/photon is refused, and nothing is written where it points', async (t) => {
  for (const planted of ['attachments', path.join('attachments', 'photon')]) {
    const { root, workspaces } = workspacesIn(t);
    const workspace = workspaces.prepare('ava');
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(elsewhere);
    mkdirSync(path.dirname(path.join(workspace, planted)), { recursive: true });
    symlinkSync(elsewhere, path.join(workspace, planted));
    const save = createFileSaver({ workspaces, now: () => 0 });
    await assert.rejects(save('ava', { id: 'a', name: 'IMG_1.PNG', bytes: Buffer.from('png') }), /not a directory of the workspace's own|is a link/);
    assert.deepEqual(readdirSync(elsewhere), [], `nothing written through a link at ${planted}`);
  }
});

test('a file at attachments/photon instead of a directory is refused', async (t) => {
  const { workspaces } = workspacesIn(t);
  const workspace = workspaces.prepare('ava');
  mkdirSync(path.join(workspace, 'attachments'));
  writeFileSync(path.join(workspace, 'attachments', 'photon'), 'not a directory');
  const save = createFileSaver({ workspaces, now: () => 0 });
  await assert.rejects(save('ava', { id: 'a', name: 'IMG_1.PNG', bytes: Buffer.from('png') }), /not a directory of the workspace's own/);
});

test('saves stop at the bound on files and on bytes, and nothing already saved is removed to make room', async (t) => {
  const { workspaces } = workspacesIn(t);
  let clock = 0;
  const byCount = createFileSaver({ workspaces, now: () => clock++, maxFiles: 2 });
  await byCount('ava', { id: 'a', name: 'a.png', bytes: Buffer.from('1') });
  await byCount('ava', { id: 'b', name: 'b.png', bytes: Buffer.from('2') });
  await assert.rejects(byCount('ava', { id: 'c', name: 'c.png', bytes: Buffer.from('3') }), /already holds 2 saved files; remove some there to save more/);
  assert.equal(readdirSync(path.join(workspaces.forAgent('ava'), SAVED_DIR)).length, 2);

  const byBytes = createFileSaver({ workspaces, now: () => clock++, maxBytes: 5 });
  await assert.rejects(byBytes('ava', { id: 'd', name: 'd.png', bytes: Buffer.from('123456') }), /would pass their 5-byte bound; remove some there to save more/);
  await byBytes('bob', { id: 'e', name: 'e.png', bytes: Buffer.from('12345') });
  await assert.rejects(byBytes('bob', { id: 'f', name: 'f.png', bytes: Buffer.from('6') }), /5-byte bound/);
});

test('two saves at once into one directory are taken one at a time, so both count against the bound', async (t) => {
  const { workspaces } = workspacesIn(t);
  let clock = 0;
  const save = createFileSaver({ workspaces, now: () => clock++, maxFiles: 1 });
  const results = await Promise.allSettled([
    save('ava', { id: 'a', name: 'a.png', bytes: Buffer.from('1') }),
    save('ava', { id: 'b', name: 'b.png', bytes: Buffer.from('2') }),
  ]);
  // Whichever goes first is saved; the other finds the directory full.
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(readdirSync(path.join(workspaces.forAgent('ava'), SAVED_DIR)).length, 1);
});

test('each agent saves into its own workspace', async (t) => {
  const { root, workspaces } = workspacesIn(t);
  const save = createFileSaver({ workspaces, now: () => 0 });
  const ava = await save('ava', { id: 'a', name: 'a.png', bytes: Buffer.from('1') });
  const bob = await save('bob', { id: 'a', name: 'a.png', bytes: Buffer.from('2') });
  assert.ok(ava.startsWith(path.join(root, 'ava', 'workspace') + path.sep));
  assert.ok(bob.startsWith(path.join(root, 'bob', 'workspace') + path.sep));
});

test('a workspace that is itself a link, as the daemon makes one from the visible agents folder, is saved into where it leads', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'photon-ws-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const visible = path.join(root, 'Stratus', 'ava', 'workspace');
  const linked = path.join(root, '.stratus', 'agents', 'ava', 'workspace');
  mkdirSync(visible, { recursive: true });
  mkdirSync(path.dirname(linked), { recursive: true });
  symlinkSync(visible, linked);
  const workspaces = { forAgent: () => linked, prepare: () => linked };
  const save = createFileSaver({ workspaces, now: () => 0 });
  const at = await save('ava', { id: 'a', name: 'IMG_1.PNG', bytes: Buffer.from('png') });
  assert.equal(path.dirname(at), path.join(visible, SAVED_DIR));
  assert.deepEqual(readFileSync(path.join(linked, SAVED_DIR, path.basename(at))), Buffer.from('png'));
});

test('a write that fails partway leaves no file under the saved name, so reading the attachment again saves it whole', async (t) => {
  const { workspaces } = workspacesIn(t);
  let clock = 0;
  let failNext = true;
  const save = createFileSaver({
    workspaces,
    now: () => clock++,
    write: async (handle, bytes) => {
      if (failNext) {
        failNext = false;
        await handle.write(bytes.subarray(0, 2));
        throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
      }
      await handle.writeFile(bytes);
    },
  });
  await assert.rejects(save('ava', { id: 'att-9', name: 'IMG_1.PNG', bytes: Buffer.from('whole photo') }), /ENOSPC/);
  const dir = path.join(workspaces.forAgent('ava'), SAVED_DIR);
  assert.deepEqual(readdirSync(dir), [], 'nothing is left behind, under its name or any other');
  const at = await save('ava', { id: 'att-9', name: 'IMG_1.PNG', bytes: Buffer.from('whole photo') });
  assert.deepEqual(readFileSync(at), Buffer.from('whole photo'));
});

test('a file left half-written by a crash is never taken for an earlier save', async (t) => {
  const { workspaces } = workspacesIn(t);
  const dir = path.join(workspaces.prepare('ava'), SAVED_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `.${savedName({ id: 'att-9', name: 'IMG_1.PNG' }, 0)}.partial`), 'wh');
  const save = createFileSaver({ workspaces, now: () => 1 });
  const at = await save('ava', { id: 'att-9', name: 'IMG_1.PNG', bytes: Buffer.from('whole photo') });
  assert.deepEqual(readFileSync(at), Buffer.from('whole photo'));
  assert.ok(!path.basename(at).startsWith('.'));
});

test('a file already at the hidden name a save writes first is never written through, so a planted hard link changes nothing', async (t) => {
  const { workspaces } = workspacesIn(t);
  const workspace = workspaces.prepare('ava');
  const dir = path.join(workspace, SAVED_DIR);
  mkdirSync(dir, { recursive: true });
  const kept = path.join(workspace, 'notes.txt');
  writeFileSync(kept, 'my notes');
  linkSync(kept, path.join(dir, `.${savedName({ id: 'att-9', name: 'IMG_1.PNG' }, 0)}.partial`));
  const save = createFileSaver({ workspaces, now: () => 0 });
  await assert.rejects(save('ava', { id: 'att-9', name: 'IMG_1.PNG', bytes: Buffer.from('photo') }), /EEXIST/);
  assert.equal(readFileSync(kept, 'utf8'), 'my notes');
});
