// Files Jack keeps for people, for good: a picture of how someone looks, their logo, a work file
// they asked him to hold on to. Unlike the working files (src/files.js, gone after a day) these
// stay, so each person gets limited room (files.perUser in the config).

import fs from 'node:fs';
import path from 'node:path';
import { cfg, DATA } from './config.js';
import { extOf, IMAGES } from './files.js';

export const KEEP_DIR = path.join(DATA, 'user-files');
const slug = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

export class UserFiles {
  constructor(db) {
    this.db = db;
  }

  get limits() {
    const l = cfg.files?.perUser || {};
    return { count: l.count ?? 12, bytes: (l.megabytes ?? 25) * 1048576, each: (l.eachMegabytes ?? 8) * 1048576 };
  }

  list(userId) {
    return this.db.all('SELECT * FROM user_files WHERE user_id = ? ORDER BY added_at', String(userId));
  }

  usage(userId) {
    const rows = this.list(userId);
    return { count: rows.length, bytes: rows.reduce((n, r) => n + r.size, 0) };
  }

  pathOf(row) {
    return path.join(KEEP_DIR, String(row.user_id), row.name);
  }

  /** A kept file by its name, or by words from its label ("face", "resume"). */
  find(userId, name) {
    const rows = this.list(userId);
    const want = slug(String(name || '').replace(/\.[a-z0-9]+$/i, ''));
    if (!want) return rows.length === 1 ? rows[0] : null;
    return rows.find((r) => r.name.toLowerCase() === String(name).toLowerCase()) || rows.find((r) => slug(r.name.replace(/\.[^.]*$/, '')) === want) || rows.find((r) => slug(r.label).includes(want) || slug(r.name).includes(want)) || null;
  }

  /**
   * Keeps a copy of a file for a person. Throws, with a message fit to tell them, when there is no room.
   * @returns the stored row
   */
  save({ userId, src, name, label, addedBy }) {
    const size = fs.statSync(src).size;
    const { count, bytes, each } = this.limits;
    const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
    if (size > each) throw new Error(`that file is ${mb(size)}; the most I keep for one file is ${mb(each)}`);
    const ext = extOf(src) || 'bin';
    const base = slug(name || label) || 'file';
    const fileName = `${base}.${ext}`;
    const existing = this.db.get('SELECT * FROM user_files WHERE user_id = ? AND name = ?', String(userId), fileName);
    const used = this.usage(userId);
    // saving under a name that is already there replaces it, so that one does not count against the room left
    if (!existing && used.count >= count) throw new Error(`there is no room: ${used.count} of ${count} files are kept already. Delete one first`);
    if (used.bytes - (existing?.size || 0) + size > bytes) throw new Error(`there is no room: ${mb(used.bytes)} of ${mb(bytes)} is used and this file is ${mb(size)}. Delete something first`);
    const dir = path.join(KEEP_DIR, String(userId));
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(src, path.join(dir, fileName));
    const kind = IMAGES.has(ext) ? 'picture' : 'file';
    this.db.run(
      `INSERT INTO user_files (user_id, name, label, kind, size, added_by, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, name) DO UPDATE SET label = excluded.label, kind = excluded.kind, size = excluded.size, added_by = excluded.added_by, added_at = excluded.added_at`,
      String(userId), fileName, label || null, kind, size, addedBy || null, Date.now(),
    );
    return { ...this.db.get('SELECT * FROM user_files WHERE user_id = ? AND name = ?', String(userId), fileName), replaced: Boolean(existing) };
  }

  remove(userId, name) {
    const row = this.find(userId, name);
    if (!row) return null;
    fs.rmSync(this.pathOf(row), { force: true });
    this.db.run('DELETE FROM user_files WHERE id = ?', row.id);
    return row;
  }
}
