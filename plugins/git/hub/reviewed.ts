// The hunks each user has marked reviewed in the review queue
// (docs/features/31-git.md#review-queue): table git_review_marks of the
// hub's database (hub-<host>.db beside the settings file,
// backend/shared/store/hubdb.ts), so every device of the hub sees the same marks.
//
// A mark names a hunk by its file's path and its contentHash
// (renderer/src/lib/hunks.ts), never by its commit: a change already checked
// stays reviewed after a rebase or a cherry-pick gives it a new commit. The
// commit it was marked in and when are kept for display only.
//
// Bounded: MAX_PER_REPO marks per user, machine and repository and MAX_MARKS
// in all, the oldest going first; a removed machine's go with it. Tables of a
// newer version are read, not written. A hub without a settings file keeps
// nothing.
import { NewerError, openShared, type DB } from '../../../backend/plugin-api/store.ts';

const FEATURE = 'git';

const MIGRATIONS = [
  `CREATE TABLE git_review_marks (
		user TEXT NOT NULL,
		machine TEXT NOT NULL,
		repo TEXT NOT NULL,
		path TEXT NOT NULL,
		content_hash TEXT NOT NULL,
		rev TEXT NOT NULL,
		at INTEGER NOT NULL,
		PRIMARY KEY (user, machine, repo, path, content_hash)
	) WITHOUT ROWID;
	CREATE INDEX git_review_marks_at ON git_review_marks (user, machine, repo, at);
	CREATE INDEX git_review_marks_all_at ON git_review_marks (at);`,
];

/** The marks kept for one user, machine and repository. */
export const MAX_PER_REPO = 20_000;
/** The marks kept in all. */
export const MAX_MARKS = 200_000;

/** Which hunk a mark is for. */
export interface HunkRef {
  path: string;
  contentHash: string;
}

/** A hunk marked reviewed: the commit it was marked in and when (ms). */
export interface ReviewMark extends HunkRef {
  commit: string;
  at: number;
}

/** Where marks are kept: one user's, of one repository of a machine. */
export interface MarkScope {
  user: string;
  machine: string;
  repo: string;
}

interface Row {
  path: unknown;
  content_hash: unknown;
  rev: unknown;
  at: unknown;
}

export class ReviewMarks {
  readonly #file: string;
  readonly #log: (line: string) => void;
  readonly #perRepo: number;
  readonly #total: number;
  #newerTold = false;

  /** limits lowers the bounds (tests). */
  constructor(file: string, log: (line: string) => void, limits: { perRepo?: number; total?: number } = {}) {
    this.#file = file;
    this.#log = log;
    this.#perRepo = limits.perRepo ?? MAX_PER_REPO;
    this.#total = limits.total ?? MAX_MARKS;
  }

  #use<T>(fn: (db: DB, writable: boolean) => T): T {
    const db = openShared(this.#file);
    try {
      let writable = true;
      try {
        db.migrate(FEATURE, MIGRATIONS);
      } catch (e) {
        if (!(e instanceof NewerError) || e.version < MIGRATIONS.length) throw e;
        writable = false;
        if (!this.#newerTold) {
          this.#newerTold = true;
          this.#log('git: the review marks are of a newer version: read, not written');
        }
      }
      return fn(db, writable);
    } finally {
      db.close();
    }
  }

  /** The scope's marks, the newest first. */
  list(s: MarkScope): ReviewMark[] {
    if (!this.#file) return [];
    return this.#use((db) => {
      const out: ReviewMark[] = [];
      for (const r of db.all<Row>(
        'SELECT path, content_hash, rev, at FROM git_review_marks WHERE user = ? AND machine = ? AND repo = ? ORDER BY at DESC LIMIT ?',
        s.user,
        s.machine,
        s.repo,
        this.#perRepo,
      )) {
        if (typeof r.path !== 'string' || typeof r.content_hash !== 'string' || typeof r.rev !== 'string' || typeof r.at !== 'number')
          continue;
        out.push({ path: r.path, contentHash: r.content_hash, commit: r.rev, at: r.at });
      }
      return out;
    });
  }

  /** Marks hunks reviewed at now (a hunk marked before takes the new commit
   * and time), then drops the oldest past the bounds. */
  mark(s: MarkScope, marks: readonly Omit<ReviewMark, 'at'>[], now = Date.now()): void {
    if (!this.#file || marks.length === 0) return;
    this.#use((db, writable) => {
      if (!writable) return;
      db.update((tx) => {
        for (const m of marks)
          tx.run(
            `INSERT INTO git_review_marks (user, machine, repo, path, content_hash, rev, at) VALUES (?, ?, ?, ?, ?, ?, ?)
					 ON CONFLICT (user, machine, repo, path, content_hash) DO UPDATE SET rev = excluded.rev, at = excluded.at`,
            s.user,
            s.machine,
            s.repo,
            m.path,
            m.contentHash,
            m.commit,
            now,
          );
        tx.run(
          `DELETE FROM git_review_marks WHERE user = ? AND machine = ? AND repo = ? AND (path, content_hash) IN (
					 SELECT path, content_hash FROM git_review_marks WHERE user = ? AND machine = ? AND repo = ? ORDER BY at DESC LIMIT -1 OFFSET ?)`,
          s.user,
          s.machine,
          s.repo,
          s.user,
          s.machine,
          s.repo,
          this.#perRepo,
        );
        const total = tx.get<{ n: number }>('SELECT count(*) AS n FROM git_review_marks')?.n ?? 0;
        if (total > this.#total)
          tx.run(
            `DELETE FROM git_review_marks WHERE (user, machine, repo, path, content_hash) IN (
						 SELECT user, machine, repo, path, content_hash FROM git_review_marks ORDER BY at ASC LIMIT ?)`,
            total - this.#total,
          );
      });
    });
  }

  /** Forgets the marks of hunks; how many there were. */
  unmark(s: MarkScope, refs: readonly HunkRef[]): number {
    if (!this.#file || refs.length === 0) return 0;
    return this.#use((db, writable) => {
      if (!writable) return 0;
      return db.update((tx) => {
        let n = 0;
        for (const r of refs)
          n += Number(
            tx.run(
              'DELETE FROM git_review_marks WHERE user = ? AND machine = ? AND repo = ? AND path = ? AND content_hash = ?',
              s.user,
              s.machine,
              s.repo,
              r.path,
              r.contentHash,
            ).changes,
          );
        return n;
      });
    });
  }

  /** Forgets every mark of a machine (it was removed). */
  forgetMachine(machine: string): void {
    if (!this.#file) return;
    this.#use((db, writable) => {
      if (writable) db.run('DELETE FROM git_review_marks WHERE machine = ?', machine);
    });
  }
}
