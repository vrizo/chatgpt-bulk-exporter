# ChatGPT Bulk Exporter

Bulk export ChatGPT conversations as Markdown, JSON, and HTML, including attachments, in a single ZIP file with project-based folders.

## Script Info

- Name: ChatGPT Bulk Exporter
- Version: 1.0.0
- Author: Vitalii Rizo
- License: MIT
- Match: `https://chatgpt.com/*`, `https://chat.openai.com/*`

## Features

- Scan all conversations or a single ChatGPT project.
- Filter by last activity date (`From` / `To`).
- Stop scanning early when chats are older than your date range.
- Group results by project (including `No Project`).
- Multi-select with:
  - Select all / deselect all / invert
  - Per-project toggles
  - Shift-click range selection
- Export each conversation to:
  - `conversation.md`
  - `conversation.json`
  - `conversation.html`
- Download conversation attachments into an `attachments/` folder.
- Build one ZIP with project and conversation folder structure.
- Pause, resume, or cancel exports.
- Progress UI with current item, details, and ETA.
- Retry and backoff behavior for rate limiting.

## Privacy

- This script runs in your browser.
- Your data is not sent to any server run by this project.
- Exported data is fetched from ChatGPT web endpoints in your logged-in browser session and saved locally as a ZIP.
- A third-party library (`marked`) is loaded from jsDelivr to render HTML output.

## Install (Violentmonkey Recommended)

1. Install the Violentmonkey browser extension.
2. Open this script URL:
   - `https://github.com/vrizo/chatgpt-bulk-exporter/raw/main/chatgpt-bulk-exporter.js`
3. Violentmonkey will prompt to install. Confirm.

Alternative: open Violentmonkey dashboard, create a new script, and paste the content of `chatgpt-bulk-exporter.js`.

## Usage

1. Open ChatGPT (`chatgpt.com` or `chat.openai.com`) and sign in.
2. Click the `Bulk Export` button at the bottom-left corner.
3. Step 1: choose source (all chats or a project) and date range, then scan.
4. Step 2: select conversations to export.
5. Step 3: start export. You can pause/resume/cancel.
6. When complete, click `Download ZIP`.

## Output Structure

```text
ChatGPT-<filters>-<count>-chats.zip
  <Project Name or _No Project>/
    <Conversation Title>/
      conversation.md
      conversation.json
      conversation.html
      attachments/
  _manifest.json
```

## Limitations

- Depends on ChatGPT web endpoints; OpenAI changes can break the script.
- Large exports can take time and use significant browser memory.
- Some attachments may fail to download if access is unavailable.

## Legal and Disclaimer

- This project is free and open source.
- Provided "as is", without warranty or guarantee of any kind.
- ChatGPT is owned by OpenAI.
- This project is independent and not affiliated with, endorsed by, or sponsored by OpenAI.
