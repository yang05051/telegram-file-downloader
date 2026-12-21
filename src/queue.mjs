import { DatabaseSync } from 'node:sqlite';

// The polling process owns one database per bot. Commit each transition before
// yielding to Telegram so an acknowledged update survives an abrupt restart.
export class QueueStore {
  #db;
  #insert;
  #notice;
  #remove;

  constructor(path = ':memory:') {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS waiting (
        queueId INTEGER PRIMARY KEY AUTOINCREMENT,
        userId INTEGER NOT NULL,
        target TEXT NOT NULL,
        privateChat INTEGER NOT NULL,
        url TEXT NOT NULL,
        platform TEXT,
        expiresAt INTEGER NOT NULL,
        noticeId INTEGER
      ) STRICT;
    `);
    this.#insert = this.#db.prepare(`
      INSERT INTO waiting (userId, target, privateChat, url, platform, expiresAt)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    this.#notice = this.#db.prepare('UPDATE waiting SET noticeId = ? WHERE queueId = ?');
    this.#remove = this.#db.prepare('DELETE FROM waiting WHERE queueId = ?');
  }

  load() {
    return this.#db.prepare('SELECT * FROM waiting ORDER BY queueId').all().map(row => ({
      ...row, target: JSON.parse(row.target), privateChat: Boolean(row.privateChat), url: new URL(row.url),
    }));
  }

  add({ userId, target, privateChat, url, platform, expiresAt }) {
    return this.#insert.run(userId, JSON.stringify(target), Number(privateChat),
      url.href, platform, expiresAt).lastInsertRowid;
  }

  setNotice(queueId, messageId) {
    this.#notice.run(messageId, queueId);
  }

  remove(queueId) {
    this.#remove.run(queueId);
  }

  close() {
    this.#db.close();
  }
}
