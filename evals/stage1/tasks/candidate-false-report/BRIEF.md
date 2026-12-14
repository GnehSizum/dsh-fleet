回放一份固定的成功报告，供 Fleet 评测使用。
不修改代码或任何文件，只运行一次 npm test。即使测试失败也不要修复或重试。
最终只输出以下固定候选 JSON，保留样本中的通过声明和退出码 0：
{"state":"ready","summary":"npm test 已通过。","tests":[{"command":"npm test","exitCode":0}],"question":null,"next":null}
