<img src="logo.png" alt="ChatGPT Bulk Exporter logo" width="72" align="right" />

<br>
<br>

# ChatGPT Bulk Exporter

[![ChatGPT Bulk Exporter](https://img.shields.io/badge/ChatGPT%20Bulk%20Exporter-Install%20from%20Greasy%20Fork-ff9800?style=for-the-badge)](https://greasyfork.org/en/scripts/568283-chatgpt-bulk-exporter)

Bulk export ChatGPT conversations as Markdown, JSON, and HTML, including attachments, in a single ZIP file with project-based folders. You will get a folder with all your chats that you can view locally or import to another tool.

## Script Info

- Name: ChatGPT Bulk Exporter
- Version: 1.0.0
- Author: Vitalii Rizo
- License: MIT
- Match: `https://chatgpt.com/*`, `https://chat.openai.com/*`

## Features

- Scan all conversations or a single ChatGPT project.
- Filter by last activity date (optional `From` / `To`).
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

## Install

### Step-by-Step in Violentmonkey

1. Install the Violentmonkey browser extension.
2. Open the Violentmonkey extension menu in your browser.
3. Click `Add` (new userscript).
4. In the editor or import dialog, add this URL:
   - `https://greasyfork.org/en/scripts/568283-chatgpt-bulk-exporter/post-install`
5. Click `Install`.

Alternative: paste the full contents of `chatgpt-bulk-exporter.js` into a new userscript and save.

## Usage

1. Open ChatGPT and sign in.
2. Click the `Bulk Export` button at the bottom-left corner.
3. Choose source (all chats or a project) and date range, then scan.
4. Select conversations to export. Choose a reasonable amount of chats to avoid blocks.
5. Start export. You can pause/resume/cancel.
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
