import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { resetAppStorage } from "../reset-app-storage"

/** 构造假 OPFS 根目录：记录被删除的顶层条目 */
function createFakeOpfsRoot(names: string[]) {
    const removed: { name: string; recursive: boolean }[] = []
    const root = {
        async *entries() {
            for (const name of names) {
                yield [name, { kind: "directory" }] as [string, { kind: string }]
            }
        },
        async removeEntry(name: string, options?: { recursive?: boolean }) {
            removed.push({ name, recursive: Boolean(options?.recursive) })
        },
    }
    return { root, removed }
}

/** 构造假 IndexedDB：按名字触发成功或被占用两种结果 */
function createFakeIndexedDb(names: string[], blocked: string[] = []) {
    const deleted: string[] = []
    const factory = {
        databases: vi.fn(async () => names.map(name => ({ name, version: 1 }))),
        deleteDatabase: vi.fn((name: string) => {
            const request: { onsuccess?: () => void; onerror?: () => void; onblocked?: () => void } = {}
            queueMicrotask(() => {
                if (blocked.includes(name)) {
                    request.onblocked?.()
                    return
                }
                deleted.push(name)
                request.onsuccess?.()
            })
            return request
        }),
    }
    return { factory, deleted }
}

describe("resetAppStorage", () => {
    beforeEach(() => {
        vi.spyOn(console, "warn").mockImplementation(() => {})
        vi.spyOn(console, "info").mockImplementation(() => {})
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    it("清空 Web Storage、Service Worker、Cache Storage、OPFS 与 IndexedDB", async () => {
        const storageCleared = { local: false, session: false }
        vi.stubGlobal("localStorage", {
            clear: () => {
                storageCleared.local = true
            },
        })
        vi.stubGlobal("sessionStorage", {
            clear: () => {
                storageCleared.session = true
            },
        })

        const unregistered: string[] = []
        const { root, removed } = createFakeOpfsRoot(["dna-builder-data-pack", "dna-builder-imgs", "fonts", "wallpaper", "agent-skills"])
        vi.stubGlobal("navigator", {
            serviceWorker: {
                getRegistrations: async () => [
                    {
                        unregister: async () => {
                            unregistered.push("sw-app.js")
                            return true
                        },
                    },
                    {
                        unregister: async () => {
                            unregistered.push("sw.js")
                            return true
                        },
                    },
                ],
            },
            storage: { getDirectory: async () => root },
        })

        const deletedCaches: string[] = []
        vi.stubGlobal("caches", {
            keys: async () => ["image-cache", "dna-builder-imgs-runtime"],
            delete: async (name: string) => {
                deletedCaches.push(name)
                return true
            },
        })

        const { factory, deleted } = createFakeIndexedDb(["dna", "dna-builder-pack"])
        vi.stubGlobal("indexedDB", factory)

        const report = await resetAppStorage()

        expect(storageCleared).toEqual({ local: true, session: true })
        expect(unregistered).toEqual(["sw-app.js", "sw.js"])
        expect(deletedCaches).toEqual(["image-cache", "dna-builder-imgs-runtime"])
        expect(removed).toEqual([
            { name: "dna-builder-data-pack", recursive: true },
            { name: "dna-builder-imgs", recursive: true },
            { name: "fonts", recursive: true },
            { name: "wallpaper", recursive: true },
            { name: "agent-skills", recursive: true },
        ])
        expect(deleted).toEqual(["dna", "dna-builder-pack"])
        expect(report).toEqual({ serviceWorkers: 2, caches: 2, opfsEntries: 5, indexedDbDatabases: 2 })
    })

    it("环境不支持枚举时按已知库名兜底删除 IndexedDB", async () => {
        vi.stubGlobal("navigator", {})
        const { factory, deleted } = createFakeIndexedDb(["dna", "dna-builder-pack"])
        vi.stubGlobal("indexedDB", { deleteDatabase: factory.deleteDatabase })

        const report = await resetAppStorage()

        expect(deleted).toEqual(["dna", "dna-builder-pack"])
        expect(report.indexedDbDatabases).toBe(2)
    })

    it("数据库被其他连接占用时跳过而不阻塞其余清理", async () => {
        vi.stubGlobal("navigator", {})
        const { factory, deleted } = createFakeIndexedDb(["dna", "dna-builder-pack"], ["dna"])
        vi.stubGlobal("indexedDB", factory)

        const report = await resetAppStorage()

        expect(deleted).toEqual(["dna-builder-pack"])
        expect(report.indexedDbDatabases).toBe(1)
    })

    it("没有任何存储能力时不抛错并返回零结果", async () => {
        vi.stubGlobal("navigator", {})
        vi.stubGlobal("indexedDB", undefined)
        vi.stubGlobal("caches", undefined)
        vi.stubGlobal("localStorage", {
            clear: () => {
                throw new Error("隐私模式禁止访问")
            },
        })
        vi.stubGlobal("sessionStorage", undefined)

        await expect(resetAppStorage()).resolves.toEqual({
            serviceWorkers: 0,
            caches: 0,
            opfsEntries: 0,
            indexedDbDatabases: 0,
        })
    })
})
