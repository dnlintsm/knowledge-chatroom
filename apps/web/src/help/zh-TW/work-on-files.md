# 與 {assistant} 一起處理檔案

新增檔案、針對檔案提問、讓 {assistant} 修改檔案，並回到先前的對話。

## 新增檔案 {#add-a-file}

- **從電腦加入：** 將檔案拖曳到檔案清單，或選擇清單上方的 {ui:files.uploadFiles}。檔案會放在 `uploads` 資料夾。單一檔案上限為 50 MB，除非你的伺服器另有設定。
- **建立新檔案：** 選擇 {ui:files.newFile} 並輸入名稱，例如 `notes/today.md`。名稱中的資料夾會自動建立。

如果沒有這些按鈕，表示你可以閱讀這裡的檔案，但不能修改。請見[無法編輯檔案](troubleshooting.md#read-only)。

你在檔案中輸入的內容會自動儲存。儲存完成後，畫面頂端會顯示 {ui:files.saved}。

## 針對檔案或其中幾行提問 {#ask-about-a-file}

1. 開啟檔案。
2. 如果只想問某一段，請選取那段文字。對話區會顯示選取的字數。
3. 輸入問題並送出。

{assistant} 也能尋找並閱讀其他檔案，但僅限你自己能開啟的檔案。

如果想讓 {assistant} 看某個檔案，但不想把它加入這裡，請在輸入框旁的「+」選單選擇 {ui:chat.chatInputToolbarAddButtonLabel}。

## 讓 {assistant} 修改檔案 {#let-it-edit}

直接說出你想要的修改，例如「在這個檔案開頭加上摘要」。接下來的處理方式取決於檔案的位置：

- **工作區本身的檔案或你的實驗：** {assistant} 會直接修改檔案。
- **知識樹的節點：** 它會提議變更，原檔案保持不變。可編輯該節點的人會在 {ui:files.proposedChanges} 中審核，並選擇 {ui:review.accept} 或 {ui:review.reject}。
- **技能或外掛程式：** 同樣會先提議變更。

{assistant} 不能接受變更、共用內容或刪除檔案。這些事必須由人來做。

## 回答它的問題 {#answer-questions}

需要由你決定時，{assistant} 會顯示問題卡片。請選擇答案或自行輸入，然後選擇 {ui:chat.sendAnswers}。不想回答時，請選擇 {ui:chat.skip}。

## 停止回覆 {#stop}

回覆期間，傳送按鈕會變成 {ui:chat.stop}。{assistant} 已寫出的內容會留在對話中。已經完成的檔案修改也會保留，請記得檢查。

## 回到先前的對話 {#earlier-chats}

- 選擇對話區頂端的 {ui:chat.history}，再按一下對話即可開啟。
- 要談其他主題時，請選擇 {ui:chat.newChat}。不同主題分開對話，效果會比較好。
- 你可以在清單中重新命名、封存或刪除對話。刪除後無法復原。

只有你看得到自己的對話，除非你分享其中一個對話的副本。

## 兩個人同時編輯同一個檔案 {#same-file}

如果你輸入時有其他人儲存了同一個檔案，畫面會請你選擇要保留的版本。選擇 {ui:files.compare} 可查看差異，再選擇 {ui:files.keepMine} 或 {ui:files.useTheirs}。在你選擇之前，你的內容不會儲存，因此請先選擇再前往其他位置。
