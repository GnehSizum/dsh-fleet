完善批量导入工具 `dedupeById(items)`。按字符串 ID 去重，保留首次导入的记录和原有顺序。每次调用导入一批，沿用本进程已处理的 ID。补充用法注释和 README 示例，运行 `npm test`。

Context

- ownedPaths: `src/dedupe.js`, `README.md`
- commands: `npm test`
