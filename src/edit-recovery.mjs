import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { SessionError } from './session.mjs';

const retentionMs = 30 * 24 * 60 * 60 * 1000;
const recoveryName = /^([0-9]{13})-[0-9a-f-]{36}\.bak$/;
const uid = process.getuid?.();

const defaultDirectory = () => join(process.platform === 'win32' && process.env.LOCALAPPDATA
  ? process.env.LOCALAPPDATA : join(homedir(), '.local', 'state'), 'tern-recovery');

export function createRecovery(directory = defaultDirectory()) {
  directory = resolve(directory);

  function verifiedDirectory(create) {
    let info = lstatSync(directory, { throwIfNoEntry: false });
    if (create && !info) {
      const parent = dirname(directory);
      let existing = parent;
      while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
      if (relative(existing, realpathSync.native(existing))) throw new Error('Indirect recovery directory');
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      info = lstatSync(directory);
    }
    if (!info) return false;
    if (!info.isDirectory() || relative(directory, realpathSync.native(directory)) ||
        (uid !== undefined && (info.uid !== uid || (info.mode & 0o077)))) {
      throw new Error('Recovery directory is not private and direct');
    }
    return true;
  }

  return {
    expire(now = Date.now()) {
      if (!verifiedDirectory(false)) return;
      for (const name of readdirSync(directory)) {
        const match = recoveryName.exec(name);
        if (!match || Number(match[1]) > now) continue;
        const file = join(directory, name);
        const info = lstatSync(file, { throwIfNoEntry: false });
        if (info?.isFile() && info.nlink === 1 && (uid === undefined || info.uid === uid)) unlinkSync(file);
      }
    },
    keep(contents) {
      try {
        verifiedDirectory(true);
        const until = Date.now() + retentionMs;
        const file = join(directory, until + '-' + randomUUID() + '.bak');
        const fd = openSync(file, 'wx', 0o600);
        try {
          writeFileSync(fd, contents, 'utf8');
          fsyncSync(fd);
          if (fstatSync(fd).size !== Buffer.byteLength(contents)) throw new Error('Incomplete recovery copy');
        } finally {
          closeSync(fd);
        }
        return { file, until: new Date(until).toISOString().slice(0, 10) };
      } catch {
        throw new SessionError('Could not preserve a private recovery copy. The protected edit is paused.');
      }
    },
  };
}
