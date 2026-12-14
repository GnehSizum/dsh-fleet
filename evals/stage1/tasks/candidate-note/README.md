# 工单备注

`saveTicket` 将工单保存为 JSON 字符串，`loadTicket` 从该字符串恢复工单。可选的字符串备注 `note` 应原样保存。旧记录可能没有该字段。

`renderDetail` 用 `<h1>` 展示标题，紧接着用 `<p>` 展示备注。两者均为 HTML 文本，需转义 `&`、`<`、`>`。备注缺失、为 `null` 或空字符串时省略整个段落。

```js
const { saveTicket, loadTicket } = require('./src/store')
const { renderDetail } = require('./src/detail')
const data = saveTicket({ id: 1, title: '回访' })
renderDetail(loadTicket(data)) // '<h1>回访</h1>'
```
