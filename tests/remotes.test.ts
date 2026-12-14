import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runGit } from '../src/server/git/runner.ts';
import {
  addRemote,
  assertSafeRemoteName,
  assertSafeRemoteUrl,
  getRepoStatus,
  listRemotes,
  removeRemote,
  setRemoteUrl,
} from '../src/server/git/service.ts';
import type { RepoEntry } from '../src/shared/types.ts';

async function makeRepo(prefix: string): Promise<{ tmpBase: string; repoPath: string }> {
  const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const repoPath = path.join(tmpBase, 'repo');
  await fs.mkdir(repoPath, { recursive: true });
  await runGit(repoPath, ['init', '--initial-branch=main']);
  return { tmpBase, repoPath };
}

function repoEntry(repoPath: string): RepoEntry {
  return { id: 'test-remotes-repo', name: 'repo', path: repoPath, addedAt: new Date().toISOString() };
}

test('listRemotes returns an empty array for a fresh repository', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remotes-empty-');
  try {
    assert.deepEqual(await listRemotes(repoPath), []);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('addRemote registers fetch and push URLs and flips repo status hasRemote', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remotes-add-');
  try {
    await addRemote(repoPath, 'origin', 'https://github.com/example/repo.git');

    const remotes = await listRemotes(repoPath);
    assert.equal(remotes.length, 1);
    assert.equal(remotes[0].name, 'origin');
    assert.equal(remotes[0].fetchUrl, 'https://github.com/example/repo.git');
    assert.equal(remotes[0].pushUrl, 'https://github.com/example/repo.git');

    const config = await runGit(repoPath, ['config', '--get', 'remote.origin.url'], {
      readOnly: true,
    });
    assert.equal(config.stdout.trim(), 'https://github.com/example/repo.git');

    const status = await getRepoStatus(repoEntry(repoPath));
    assert.equal(status.hasRemote, true);
    assert.equal(status.remoteName, 'origin');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('listRemotes returns multiple remotes sorted by name', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remotes-multi-');
  try {
    await addRemote(repoPath, 'origin', 'https://github.com/example/repo.git');
    await addRemote(repoPath, 'upstream', 'git@github.com:upstream/repo.git');

    const remotes = await listRemotes(repoPath);
    assert.deepEqual(
      remotes.map((remote) => remote.name),
      ['origin', 'upstream'],
    );
    const upstream = remotes.find((remote) => remote.name === 'upstream');
    assert.ok(upstream);
    assert.equal(upstream.fetchUrl, 'git@github.com:upstream/repo.git');
    assert.equal(upstream.pushUrl, 'git@github.com:upstream/repo.git');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('setRemoteUrl replaces the stored remote URL', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remotes-seturl-');
  try {
    await addRemote(repoPath, 'origin', 'https://github.com/example/repo.git');
    await setRemoteUrl(repoPath, 'origin', 'ssh://git@example.com:22/other/repo.git');

    const remotes = await listRemotes(repoPath);
    assert.equal(remotes.length, 1);
    assert.equal(remotes[0].fetchUrl, 'ssh://git@example.com:22/other/repo.git');
    assert.equal(remotes[0].pushUrl, 'ssh://git@example.com:22/other/repo.git');
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('removeRemote deletes the remote from config', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remotes-remove-');
  try {
    await addRemote(repoPath, 'origin', 'https://github.com/example/repo.git');
    await addRemote(repoPath, 'upstream', 'git@github.com:upstream/repo.git');

    await removeRemote(repoPath, 'upstream');
    assert.deepEqual(
      (await listRemotes(repoPath)).map((remote) => remote.name),
      ['origin'],
    );

    await removeRemote(repoPath, 'origin');
    assert.deepEqual(await listRemotes(repoPath), []);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('remote name and URL validation rejects unsafe input without touching config', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remotes-invalid-');
  try {
    await addRemote(repoPath, 'origin', 'https://github.com/example/repo.git');
    const before = await listRemotes(repoPath);

    const invalidNames = ['', '-x', 'a b', 'a..b', 'a.lock', 'a/b', 'a\nb', 'a'.repeat(65)];
    for (const badName of invalidNames) {
      assert.throws(() => assertSafeRemoteName(badName), /Invalid remote name/);
      await assert.rejects(
        () => addRemote(repoPath, badName, 'https://github.com/example/repo.git'),
        /Invalid remote name/,
      );
    }

    const invalidUrls = [
      '',
      '-oProxyCommand=evil',
      'ext::sh -c "echo pwned"',
      'fd::7',
      'ftp://example.com/repo.git',
      'https://example.com/repo\n.git',
      'a'.repeat(2049),
    ];
    for (const badUrl of invalidUrls) {
      assert.throws(() => assertSafeRemoteUrl(badUrl), /Unsupported remote URL/);
      await assert.rejects(
        () => addRemote(repoPath, 'other', badUrl),
        /Unsupported remote URL/,
      );
    }

    const missingRemotePattern = /No such remote|does not exist|Invalid remote name/i;
    await assert.rejects(
      () => setRemoteUrl(repoPath, 'nope', 'https://github.com/example/repo.git'),
      missingRemotePattern,
    );
    await assert.rejects(() => removeRemote(repoPath, 'nope'), missingRemotePattern);

    assert.deepEqual(await listRemotes(repoPath), before);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});

test('remote URL validation accepts supported transport forms', async () => {
  const { tmpBase, repoPath } = await makeRepo('gitdock-remotes-valid-urls-');
  try {
    const validUrls = [
      'https://github.com/example/repo.git',
      'http://example.com/repo.git',
      'ssh://git@host:22/r.git',
      'git://host/r.git',
      'file:///C:/repo.git',
      'C:\\repo.git',
      '\\\\server\\share\\repo.git',
      '/srv/git/repo.git',
      'git@github.com:user/repo.git',
    ];

    let index = 0;
    for (const url of validUrls) {
      index += 1;
      const name = `remote${index}`;
      assert.equal(assertSafeRemoteUrl(url), url.trim());
      await addRemote(repoPath, name, url);
      const added = (await listRemotes(repoPath)).find((remote) => remote.name === name);
      assert.ok(added, `expected ${name} to be added for ${url}`);
      assert.equal(added.fetchUrl, url.trim());
    }

    assert.equal((await listRemotes(repoPath)).length, validUrls.length);
  } finally {
    await fs.rm(tmpBase, { recursive: true, force: true });
  }
});
