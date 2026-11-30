import type { BrowserHome, DirListingPage, DirListingRequest } from "../ipc/contract";
import type { IpcClient } from "../ipc/client";

/** 测试用键：把「根 + 片段」拼成查表键，仅存在于测试替身里。 */
export function targetKey(rootId: string, segments: string[]): string {
  return JSON.stringify([rootId, ...segments]);
}

/**
 * 内存版 IPC 端口实现。
 *
 * 它替代的是传输层（Tauri invoke），不是后端语义：枚举与排序的真实行为由
 * `src-tauri/tests/directory_listing.rs` 覆盖。
 */
export class StubIpcClient implements IpcClient {
  readonly calls: DirListingRequest[] = [];

  constructor(
    private readonly home: BrowserHome,
    private readonly pages: Map<string, DirListingPage>,
  ) {}

  getBrowserHome(): Promise<BrowserHome> {
    return Promise.resolve(this.home);
  }

  listDirectoryPage(request: DirListingRequest): Promise<DirListingPage> {
    this.calls.push(request);
    const page = this.pages.get(targetKey(request.target.rootId, request.target.segments));
    return page ? Promise.resolve(page) : Promise.reject(new Error("测试夹具缺少该目录的页面"));
  }
}

const USERS_PAGE: DirListingPage = {
  entries: [
    {
      id: "dir-docs",
      name: "docs",
      kind: "directory",
      sizeBytes: null,
      modifiedAtMs: 1_796_112_000_000,
      isPlaceholder: false,
    },
    {
      id: "file-a",
      name: "a.txt",
      kind: "file",
      sizeBytes: 1_024,
      modifiedAtMs: 1_796_025_600_000,
      isPlaceholder: false,
    },
    {
      id: "file-b",
      name: "b.txt",
      kind: "file",
      sizeBytes: 2_048,
      modifiedAtMs: 1_796_000_000_000,
      isPlaceholder: false,
    },
  ],
  total: 3,
  nextOffset: null,
};

const DOCS_PAGE: DirListingPage = {
  entries: [
    {
      id: "file-inside",
      name: "inside.txt",
      kind: "file",
      sizeBytes: 12,
      modifiedAtMs: 1_796_112_000_000,
      isPlaceholder: false,
    },
  ],
  total: 1,
  nextOffset: null,
};

/** 固定夹具：`C:\Users` 有 3 项，`C:\Users\docs` 有 1 项。 */
export function createBrowserStub(): StubIpcClient {
  return new StubIpcClient(
    {
      roots: [{ id: "drive-c", label: "C:" }],
      initialTarget: { rootId: "drive-c", segments: ["Users"] },
    },
    new Map([
      [targetKey("drive-c", ["Users"]), USERS_PAGE],
      [targetKey("drive-c", ["Users", "docs"]), DOCS_PAGE],
    ]),
  );
}
