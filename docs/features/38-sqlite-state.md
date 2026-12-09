# 38 · State in SQLite

The state the program keeps for itself (the hub's grants and records, the machines' caches and snapshots, the chat host's journal) is in SQLite databases with versioned schemas, one per owner and host.

## Context

The features need transactions and crash safety without a compiled addon, on homes several hosts may share over NFS, where SQLite's write-ahead log works for one host only (its `-shm` is shared memory). What the user edits or backs up stays in JSON files ([13](13-settings-and-appearance.md)).

## Decisions

### `node:sqlite`, one database per owner

`open` and `openShared` of `backend/shared/store` use `node:sqlite`, which Bun and the desktop app's Node both have. Rejected: a native SQLite module, a compiled addon per platform. No two processes of different roles write one database (the hub's, a machine agent's, the chat host's), and several features of one owner share its database, each versioning its own tables. Non-goals: a database shared by processes of different roles, and replication.

### Off the event loop

`node:sqlite` is synchronous, so statements run in worker threads (`backend/hosts/bun/state-worker.ts` on machines, `backend/hosts/common/hub-state-worker.ts` in the hub). The exception is the hub's authorization tables: a handful of rows read into memory at startup and written durably on an administrator's change (`backend/kernel/access/store.ts`).

### Write-ahead log, durable where it matters

Connections use WAL with `synchronous` NORMAL (a power loss may lose the last transactions, never the database) and `IMMEDIATE` transactions; `DB.durable` syncs a commit before it returns where a record must exist before something happens (the vault's release records, history snapshots).

### Per-host names

A database a process of a machine owns is named for its host with `hostFile`, whose naming rules (the host's id, files of earlier releases adopted where they are) are [40](40-shared-homes.md#the-hosts-name-in-its-files)'s. Rejected: the host's short name, which clones and equal names in two domains would share; and a rollback journal on shared homes, where readers would wait for frequent writers. `pruneHostFiles` removes other hosts' databases unused for 30 days, only under SQLite's writer lock taken without waiting, never another instance's, and none on Windows.

## Invariants

- Directory 0700, files 0600, the user's and not links, SQLite's `-wal`, `-shm` and `-journal` included (`UnsafeError`); on Windows the profile's ACL.
- `PRAGMA user_version` counts migrations; a released migration never changes, and a schema change is a new one at the end.
- A database of a newer version opens read-only (`NewerError`): each owner reads it and writes nothing (history's writes answer `io`, the vault refuses releases, usage keeps its cache in memory, whiteboards open read-only, Git's review marks are read and not kept, a chat host does not serve).
- A hub without a settings file keeps its state in memory.
