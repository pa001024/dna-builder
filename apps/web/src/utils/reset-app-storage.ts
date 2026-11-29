/**
 * 应用本地存储的彻底清理。
 *
 * 设置页的「重置」要把本机状态恢复成首次打开的样子：
 * Service Worker、Cache Storage、OPFS（数据包 / 图片 / 字体 / 壁纸 / 技能缓存都挂在这里）、
 * IndexedDB 与 Web Storage 全部清空。本模块只负责清理，刷新页面由调用方决定。
 */

import { APP_INDEXEDDB_NAME } from "@/store/db"
import { PACK_INDEXEDDB_NAME } from "@/utils/data-pack/pack-storage"

/** 环境不支持枚举 IndexedDB 时，按已知库名兜底删除（库名与各自创建点同源） */
const KNOWN_INDEXEDDB_NAMES = [APP_INDEXEDDB_NAME, PACK_INDEXEDDB_NAME]

/** 各存储层的清理结果 */
export interface AppStorageResetReport {
    /** 注销的 Service Worker 数量 */
    serviceWorkers: number
    /** 删除的 Cache Storage 桶数量 */
    caches: number
    /** 删除的 OPFS 顶层条目数量 */
    opfsEntries: number
    /** 删除的 IndexedDB 数据库数量 */
    indexedDbDatabases: number
}

/**
 * 清空 localStorage 与 sessionStorage。
 */
function clearWebStorage(): void {
    try {
        localStorage.clear()
    } catch (error) {
        console.warn("重置：清空 localStorage 失败", error)
    }

    try {
        sessionStorage.clear()
    } catch (error) {
        console.warn("重置：清空 sessionStorage 失败", error)
    }
}

/**
 * 注销当前源下的全部 Service Worker（图片服务线程与 PWA 缓存线程）。
 * @returns 注销数量
 */
async function unregisterServiceWorkers(): Promise<number> {
    if (typeof navigator === "undefined" || !navigator.serviceWorker) {
        return 0
    }

    try {
        const registrations = await navigator.serviceWorker.getRegistrations()
        const results = await Promise.all(registrations.map(registration => registration.unregister().catch(() => false)))
        return results.filter(Boolean).length
    } catch (error) {
        console.warn("重置：注销 Service Worker 失败", error)
        return 0
    }
}

/**
 * 删除全部 Cache Storage（PWA 预缓存、图片运行时缓存等）。
 * @returns 删除数量
 */
async function clearCacheStorage(): Promise<number> {
    if (typeof caches === "undefined") {
        return 0
    }

    try {
        const names = await caches.keys()
        const results = await Promise.all(names.map(name => caches.delete(name).catch(() => false)))
        return results.filter(Boolean).length
    } catch (error) {
        console.warn("重置：清空 Cache Storage 失败", error)
        return 0
    }
}

/**
 * 清空 OPFS 根目录：数据包、图片、字体、壁纸与技能缓存都在根目录下。
 * @returns 删除的顶层条目数量
 */
async function clearOpfs(): Promise<number> {
    if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) {
        return 0
    }

    try {
        const root = await navigator.storage.getDirectory()
        // 先收集再删除：边迭代边删会让目录迭代器漏掉条目
        const names: string[] = []
        for await (const [name] of root.entries()) {
            names.push(name)
        }

        await Promise.all(names.map(name => root.removeEntry(name, { recursive: true }).catch(() => {})))
        return names.length
    } catch (error) {
        console.warn("重置：清空 OPFS 失败", error)
        return 0
    }
}

/**
 * 枚举当前源下的 IndexedDB 数据库名，不支持枚举时退回已知库名。
 * @returns 数据库名列表
 */
async function listIndexedDbNames(): Promise<string[]> {
    if (typeof indexedDB === "undefined") {
        return []
    }

    if (typeof indexedDB.databases === "function") {
        try {
            const infos = await indexedDB.databases()
            const names = infos.map(info => info.name).filter((name): name is string => Boolean(name))
            return names.length ? names : [...KNOWN_INDEXEDDB_NAMES]
        } catch (error) {
            console.warn("重置：枚举 IndexedDB 失败，按已知库名清理", error)
        }
    }

    return [...KNOWN_INDEXEDDB_NAMES]
}

/**
 * 删除单个 IndexedDB 数据库。
 *
 * 其他连接（各 Dexie 实例）收到 versionchange 后会自行关闭；
 * 真被其他标签页占用时删除请求会挂起，这里不阻塞重置流程，
 * 刷新后连接一并释放，残留库下次重置再删。
 * @param name 数据库名
 * @returns 是否删除成功
 */
function deleteIndexedDb(name: string): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false
        const finish = (deleted: boolean) => {
            if (settled) {
                return
            }
            settled = true
            resolve(deleted)
        }

        try {
            const request = indexedDB.deleteDatabase(name)
            request.onsuccess = () => finish(true)
            request.onerror = () => finish(false)
            request.onblocked = () => {
                console.warn(`重置：IndexedDB ${name} 仍被其他连接占用`)
                finish(false)
            }
        } catch (error) {
            console.warn(`重置：删除 IndexedDB ${name} 失败`, error)
            finish(false)
        }
    })
}

/**
 * 删除全部 IndexedDB 数据库。
 * @returns 删除成功的数量
 */
async function clearIndexedDb(): Promise<number> {
    const names = await listIndexedDbNames()
    const results = await Promise.all(names.map(name => deleteIndexedDb(name)))
    return results.filter(Boolean).length
}

/**
 * 清空本应用的全部本地存储。
 * @returns 各层清理结果
 */
export async function resetAppStorage(): Promise<AppStorageResetReport> {
    const serviceWorkers = await unregisterServiceWorkers()
    const cacheCount = await clearCacheStorage()
    const opfsEntries = await clearOpfs()
    const indexedDbDatabases = await clearIndexedDb()
    // Web Storage 放最后：前面几步耗时较长，期间后台任务若回写设置也不会再落到已清空的键上
    clearWebStorage()

    return { serviceWorkers, caches: cacheCount, opfsEntries, indexedDbDatabases }
}
