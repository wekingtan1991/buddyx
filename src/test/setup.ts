/**
 * 全局测试预算（票 #181）。
 *
 * `waitFor` 默认 `asyncUtilTimeout: 1000ms` 是按空载机器定的：本机残留进程或
 * CI 共享 runner 一旦抢 CPU，等一次 React 状态翻转/一次异步分页就会超时，
 * 表现成「随机某条 aria/focus 断言失败」。放宽到 5s 只改等待上限，
 * 不改断言、不放水、不加重试——真回归依然会红，只是不再被机器噪声误判。
 */
import { configure } from "@testing-library/react";

configure({ asyncUtilTimeout: 5_000 });
