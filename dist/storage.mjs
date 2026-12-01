const DATABASE_NAME = "ble-wearable-lab";
const DATABASE_VERSION = 1;

const STORE_NAMES = [
  "sessions",
  "readings",
  "packets",
  "events",
  "deviceProfiles",
];

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function rowsForSession(store, sessionId) {
  const index = store.index("sessionId");
  return requestResult(index.getAll(IDBKeyRange.only(sessionId)));
}

export class SessionStore {
  constructor({ name = DATABASE_NAME, indexedDB = globalThis.indexedDB } = {}) {
    this.name = name;
    this.indexedDB = indexedDB;
    this.db = null;
    this.opening = null;
  }

  open() {
    if (this.db) return Promise.resolve(this.db);
    if (this.opening) return this.opening;
    if (!this.indexedDB) return Promise.reject(new Error("IndexedDB is unavailable"));

    this.opening = new Promise((resolve, reject) => {
      let request;
      try {
        request = this.indexedDB.open(this.name, DATABASE_VERSION);
      } catch (error) {
        reject(error);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of STORE_NAMES) {
          if (db.objectStoreNames.contains(name)) continue;
          const store = db.createObjectStore(name, { keyPath: "id" });
          if (["readings", "packets", "events"].includes(name)) {
            store.createIndex("sessionId", "sessionId", { unique: false });
          }
        }
      };
      request.onsuccess = () => {
        this.db = request.result;
        this.db.onversionchange = () => {
          this.db.close();
          this.db = null;
          this.opening = null;
        };
        resolve(this.db);
      };
      request.onerror = () => reject(request.error ?? new Error("Could not open IndexedDB"));
      request.onblocked = () => reject(new Error("Opening IndexedDB was blocked"));
    }).finally(() => {
      if (!this.db) this.opening = null;
    });
    return this.opening;
  }

  async saveSession(session) {
    const db = await this.open();
    const tx = db.transaction("sessions", "readwrite");
    const done = transactionDone(tx);
    tx.objectStore("sessions").put(session);
    await done;
    return session;
  }

  async append({ readings = [], packets = [], events = [] } = {}) {
    for (const [name, rows] of Object.entries({ readings, packets, events })) {
      if (!Array.isArray(rows)) throw new TypeError(`${name} must be an array`);
      for (const row of rows) {
        if (!row || row.id == null || row.sessionId == null) {
          throw new TypeError(`Each ${name} row must have id and sessionId`);
        }
      }
    }
    const db = await this.open();
    const tx = db.transaction(["readings", "packets", "events"], "readwrite");
    const done = transactionDone(tx);
    for (const [name, rows] of Object.entries({ readings, packets, events })) {
      const store = tx.objectStore(name);
      for (const row of rows) store.put(row);
    }
    await done;
  }

  async listSessions() {
    const db = await this.open();
    const sessions = await requestResult(db.transaction("sessions", "readonly").objectStore("sessions").getAll());
    return sessions.sort((a, b) => {
      const aTime = Date.parse(a.startedAt ?? a.createdAt ?? a.timestamp ?? 0) || 0;
      const bTime = Date.parse(b.startedAt ?? b.createdAt ?? b.timestamp ?? 0) || 0;
      return bTime - aTime;
    });
  }

  async loadSession(id) {
    const db = await this.open();
    const tx = db.transaction(["sessions", "readings", "packets", "events"], "readonly");
    const sessionRequest = requestResult(tx.objectStore("sessions").get(id));
    const readingsRequest = rowsForSession(tx.objectStore("readings"), id);
    const packetsRequest = rowsForSession(tx.objectStore("packets"), id);
    const eventsRequest = rowsForSession(tx.objectStore("events"), id);
    const [session, readings, packets, events] = await Promise.all([
      sessionRequest,
      readingsRequest,
      packetsRequest,
      eventsRequest,
    ]);
    return { session: session ?? null, readings, packets, events };
  }

  async deleteSession(id) {
    const db = await this.open();
    const tx = db.transaction(["sessions", "readings", "packets", "events"], "readwrite");
    const done = transactionDone(tx);
    tx.objectStore("sessions").delete(id);
    for (const name of ["readings", "packets", "events"]) {
      const store = tx.objectStore(name);
      const index = store.index("sessionId");
      const request = index.openKeyCursor(IDBKeyRange.only(id));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          store.delete(cursor.primaryKey);
          cursor.continue();
        }
      };
    }
    await done;
  }

  async clear() {
    const db = await this.open();
    const tx = db.transaction(STORE_NAMES, "readwrite");
    const done = transactionDone(tx);
    for (const name of STORE_NAMES) tx.objectStore(name).clear();
    await done;
  }

  async saveProfile(profile) {
    const db = await this.open();
    const tx = db.transaction("deviceProfiles", "readwrite");
    const done = transactionDone(tx);
    tx.objectStore("deviceProfiles").put(profile);
    await done;
    return profile;
  }
}
