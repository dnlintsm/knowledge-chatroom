# 透過 LiteLLM 上架聊天工具

適用於內建 Python agent 和聊天「＋」選單。未被內建 plugin 引用的 MCP 服務會各自成為一個 Deployment plugin，使用者在對話中手動啟用。LiteLLM 負責路由和權限，團隊自行部署 MCP 服務。聊天室從本機設定建立選單，所以只在 LiteLLM 註冊服務，選單不會自動更新。

```text
聊天室選取「產品目錄」 → agent-py → LiteLLM /mcp → catalog /mcp → lookup_product
```

這個範例使用共用 virtual key，只適合所有可使用聊天室的人都能讀取的資料。選單沒有依 workspace 分權。若涉及個人資料、檔案或寫入操作，先設計逐人授權、租戶隔離和稽核。範例不轉送身分、儲存或記憶體 token。已有這些需求的服務請保留原連線，直到確認 gateway 只把指定標頭傳給正確上游，且上游驗證簽章和受眾。參考[身分與權限說明](../../docs/development.md#outside-mcp-servers)。

## 1. 開發者準備服務

已有 Streamable HTTP MCP 服務可直接用其 URL。想先試跑，可在 repo 根目錄執行以下指令。

```bash
uv sync --locked --all-packages
uv run --locked python examples/litellm-mcp/server.py
```

[server.py](server.py) 只監聽本機。用 MCP Inspector 連到 `http://127.0.0.1:9400/mcp`，選 `lookup_product`，送出 `{"sku":"DEMO-001"}` 應得到 `Blue notebook`。部署時請提供 gateway 能存取的內網 HTTPS URL，限制來源或設定服務驗證。容器內的 localhost 指向容器自己。

## 2. 管理者在 LiteLLM 註冊

1. 將 [litellm.yaml](litellm.yaml) 的 `catalog` 合併到既有 `mcp_servers`，替換上游 URL 和 `allowed_tools`。保留既有 gateway 驗證設定。上游若需要憑證，在 gateway 的祕密管理系統設定。依部署方式重新載入。
2. 建立專用 virtual key，限制只能存取 `catalog` 和核准的工具。不要使用 master key。`x-mcp-servers` 是路由選擇，不能代替權限。若目前版本無法隔離，先使用獨立 gateway 實例。
3. 用支援自訂標頭的 MCP Inspector 連到 `https://gateway.example.com/mcp`（換成實際 URL），帶入 [mcp.json](mcp.json) 兩個標頭，將變數替換為測試 key。確認 `tools/list` 只列出核准工具，使用實際回傳名稱執行相同查詢。再測試無 key、移除路由標頭和改選未授權服務，確認都無法取得越權資料。

設定欄位依 LiteLLM 1.114.2 核對。各版本可能加上工具名稱前綴，請以部署環境為準。[LiteLLM MCP 文件](https://docs.litellm.ai/docs/mcp)

## 3. 將服務加入聊天室

複製 [mcp.json](mcp.json) 的 `catalog` 項目到現有 `mcpServers`。將名稱、`x-mcp-servers`、顯示文字及金鑰變數名換成自己的值。URL 填 gateway 的 MCP 端點。每個服務用不同的 key。這是部署設定，請勿當成 Hub plugin 的 `.mcp.json` 上傳，後者不支援環境變數。JSON 保留字面值 `${CATALOG_GATEWAY_KEY}`，不要提交密鑰。

- 只有 `api` 讀取 `MCP_SERVERS`（JSON 或檔案路徑）。`agent-py` 每次從 `GET /plugins/run` 取得設定。兩個服務各自從執行環境取得 `CATALOG_GATEWAY_KEY`。缺少變數時會展開成空字串。重新啟動兩個服務。
- 在 Plugins 確認有效模式。對話、個人或工作區設定可覆寫預設值。`manual` 讓 agent 只在啟用時載入這組工具。agent 可自動呼叫這條連線提供的所有工具。`ui.tools: []` 只關閉網頁直接呼叫，無法限制 agent。
- 使用自訂遠端 agent 時，還要在遠端[處理工具選取狀態](../../docs/remote-agent.md)並配置連線。

若用 Docker Compose 試跑，先替換兩個範例網址，透過 shell 或祕密管理工具提供 `CATALOG_GATEWAY_KEY`。以下覆寫檔會取代原本的 `MCP_SERVERS`，有其他服務時先把它們合併進 JSON。

```bash
docker compose -f docker-compose.yml -f examples/litellm-mcp/compose.yaml --profile demo up -d --build
```

## 4. 上架 PR 檢查表

- [ ] 服務名稱、維護團隊、用途、資料範圍、上游 URL、核准工具、金鑰變數名稱。附測試輸入和預期輸出，移除敏感資料。
- [ ] 管理者確認 gateway 正向和越權測試通過。先在測試環境啟用。
- [ ] 登入後查看 `GET /api/tools`，確認有 `catalog` 且 `callable` 為空。這只驗證選單設定。
- [ ] 新對話從「＋」選取「查詢產品目錄」，要求「請用產品目錄查 DEMO-001」。確認有實際工具呼叫、回覆 Blue notebook，並核對 gateway 紀錄。移除選取後再次詢問，確認沒有新的 catalog 呼叫。
- [ ] 正式環境重做驗收。若需下架，撤銷專用 key、移除聊天室項目並重啟兩個服務。確認沒有其他使用者依賴後再移除 gateway 註冊。
