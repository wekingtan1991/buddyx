import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

/**
 * ESLint 9 flat config。
 *
 * 分工（coding-standards §5）：本文件覆盖 TS/React 代码规则与 React Compiler 约束，
 * 排版交给 Prettier（eslint-config-prettier 关掉冲突规则），Rust 交给 rustfmt/clippy。
 *
 * React Compiler 规则自 eslint-plugin-react-hooks v6 起并入该插件（immutability / purity /
 * set-state-in-render 等），因此不再单独引入 eslint-plugin-react-compiler（其最新版仍是 RC，
 * 违反 ADR-0001「只用稳定版」）。
 */
export default tseslint.config(
  {
    ignores: [
      "dist/**",
      "node_modules/**",
      "src-tauri/target/**",
      "src-tauri/gen/**",
      "src-tauri/icons/**",
      ".scratch/**",
      // Agent 会话的一次性脚本目录（与 .scratch 同义），不入库也不参与 lint；
      // .box-agent/** 是平台 agent 的台账目录。三者口径见 AGENTS.md「临时文件纪律」，
      // 本清单与 .gitignore、.prettierignore 三处必须同步（票 #218）。
      ".box-agent-scratch/**",
      ".box-agent/**",
      // 独立的设计稿原型（不在应用构建图里），避免全仓 lint 被它拖红
      "design-lab/**",
    ],
  },

  js.configs.recommended,

  {
    // 警告不修就永远是警告——和 clippy -D warnings 保持同一套态度
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },

  {
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.recommendedTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      globals: globals.browser,
      parserOptions: {
        // 用 projectService 而不是手工列 project 列表：测试、配置、源码各自命中最近的 tsconfig
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      "react-hooks": reactHooks,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,

      // coding-standards §4.1：禁 any、禁包装类型
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-restricted-types": [
        "error",
        {
          types: {
            Object: "用 object 或具体形状；Object 几乎总是错的（§4.1）",
            String: "用 string（§4.1）",
            Number: "用 number（§4.1）",
            Boolean: "用 boolean（§4.1）",
            Symbol: "用 symbol（§4.1）",
            Function: "写出具体的函数签名（§4.1）",
          },
        },
      ],
      "@typescript-eslint/ban-ts-comment": [
        "error",
        { "ts-ignore": true, "ts-expect-error": "allow-with-description" },
      ],

      // coding-standards §4.3：禁止悬空 Promise / 空 catch
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-console": ["warn", { allow: ["warn", "error"] }],
      eqeqeq: ["error", "always"],
    },
  },

  {
    // 构建/工具脚本跑在 Node 里，不是浏览器
    files: ["*.config.{js,ts,mjs}", "vite.config.ts"],
    languageOptions: {
      globals: globals.node,
    },
  },

  {
    // 票 #199：发布链脚本跑在 Node 里
    files: ["tools/release/**/*.mjs"],
    languageOptions: {
      globals: globals.node,
    },
  },

  prettier,
);
