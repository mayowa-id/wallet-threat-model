import { DatabaseSync } from 'node:sqlite';

// One versioned wallet snapshot per database for the reference implementation.
export class SqliteLedgerStore {
  #db;

  constructor(path) {
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS wallet_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          snapshot TEXT NOT NULL
        );
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  read() {
    const row = this.#db.prepare('SELECT snapshot FROM wallet_state WHERE id = 1').get();
    return row ? JSON.parse(row.snapshot) : undefined;
  }

  update(change) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const state = this.read();
      const previous = JSON.stringify(state);
      const next = JSON.stringify(change(state));
      if (next !== previous) {
        this.#db.prepare(`
          INSERT INTO wallet_state (id, snapshot) VALUES (1, ?)
          ON CONFLICT (id) DO UPDATE SET snapshot = excluded.snapshot
        `).run(next);
      }
      this.#db.exec('COMMIT');
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  close() {
    this.#db.close();
  }
}
