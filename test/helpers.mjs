import fakeIDB, { IDBKeyRange } from 'fake-indexeddb'
import { webcrypto } from 'node:crypto'

if (!globalThis.indexedDB) globalThis.indexedDB = fakeIDB
if (!globalThis.IDBKeyRange) globalThis.IDBKeyRange = IDBKeyRange
if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto

export class LocalStorageMock {
  constructor() { this.store = {} }
  getItem(k) { return this.store[k] ?? null }
  setItem(k, v) { this.store[k] = String(v) }
  removeItem(k) { delete this.store[k] }
  get length() { return Object.keys(this.store).length }
  key(i) { return Object.keys(this.store)[i] ?? null }
  clear() { this.store = {} }
}
