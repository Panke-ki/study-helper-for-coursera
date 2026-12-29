[Русский](README.md) | **English**

# Study Helper for Coursera

An extension for Chrome and other Chromium-based browsers. It adds a panel to Coursera pages that goes through videos and readings and uses AI to suggest answers to assignments.

> [!WARNING]
> Automated course completion and AI-generated answers may violate Coursera's terms, its Honor Code, and your school's rules. Possible consequences include account suspension and the loss of results and certificates. You use the extension at your own risk. The disclaimer and its limits are set out in [DISCLAIMER.md](DISCLAIMER.md) and do not exclude liability that cannot be excluded or limited under applicable law.

<p align="center">
  <img src="docs/course-en.png" width="32%" alt="“Course” tab">
  <img src="docs/ai-en.png" width="32%" alt="“AI” tab">
  <img src="docs/more-en.png" width="32%" alt="“More” tab">
</p>

## Features

**“Course” tab**

- **Auto-skip videos and readings**: skips through videos, marks readings as completed, and moves on.
- **Click “Continue” after videos**: you watch the videos yourself, and the extension only opens the next item.
- **Skip and go on**: skips the current item.
- **Complete the whole course**: marks videos and readings by sending requests to Coursera's server and launches labs if you have consented to data sharing. The videos are not played and the readings are not opened: the extension sends fake viewing records on your behalf. If the server doesn't accept these requests, the panel suggests watching in several windows.
- **Watch in several windows at 3×**: opens 1 to 6 windows and plays unfinished videos in them without seeking. Coursera's player is told that the speed is no higher than 2×. The “Stop” button closes these windows and stops the requests sent by “Complete the whole course”.

The bottom of the tab shows the current lesson and how much of the course is completed. The “← Unfinished” and “Unfinished →” buttons open the nearest unfinished lesson. The same buttons are at the bottom of the “AI” tab.

**“AI” tab**

- **Solve quiz**: selects answers on the page. It does not submit the quiz: check the answers, then submit it yourself or with “Submit quiz”. The exception is questions inside videos: the extension answers and submits them itself, including during auto-skip and when watching in several windows.
- **Write answer**: writes text for a written assignment. Check it before submitting, too. The answer goes straight into the field on the page, and the panel shows a summary. If the text can't be added, you can copy it from the panel.
- **Submit quiz**, **Submit answer**: tick the box below the work for you and submit it if everything is answered. This is usually the Coursera Honor Code box: you confirm that you know the consequences of submitting work that isn't yours. The work is submitted in your name, and attempts may be limited. In a Dialogue, “Submit answer” sends the message. Unless you click these buttons, the extension does not submit quizzes or assignments, except for questions inside videos.
- **AI level**: “Light”, “Standard”, “Smart”, or “Max”. Higher levels use stronger models, but this comes at a cost:
  - answers take longer, sometimes 1–2 minutes or more on “Smart” and “Max”;
  - free limits usually run out faster: the model reasons longer and uses more tokens, and stronger models often have lower limits;
  - on a paid plan, each answer costs more;
  - several services may receive your question if you have saved several keys: they are asked one at a time, and if one doesn't respond, the question goes to the next. Answers are not compared; the first one received is used;
  - on “Light” and “Standard”, if Gemini doesn't respond within 7 seconds, the same question is also sent to the next Gemini model, and the first answer is used. Such a question may use up your limit, or cost you, for several requests. You can turn this off on the “More” tab: then the next model is asked only if the first one refuses or doesn't answer within 45 seconds.

  If a model's limit is reached, the extension tries the next available one. “Standard” is enough for simple quizzes; save “Smart” and “Max” for difficult questions.
- **AI sees the screen**: attaches a screenshot of the visible part of the tab to the question. Off by default.
- **Peer reviews: auto max points**: selects the highest score in peer reviews without evaluating the work itself. Off by default because it affects other students' grades.

**“More” tab**

Theme, language (Russian or English, same as the browser by default), panel position reset, saved quiz answers, the second request to Gemini (on by default), and a request log (for debugging, off by default).

The “Show” button next to the memory counter opens a page listing the saved questions, with search and export to a `.txt` file. The “Save backup” and “Load backup” buttons transfer saved answers using a `.json` file: save one before removing the extension or moving to another computer.

## Installation

1. Download the latest version's archive from the [Releases](../../releases) page and unpack it.
2. Open `chrome://extensions`.
3. Turn on “Developer mode”.
4. Click “Load unpacked” and select the folder that contains `manifest.json`.
5. Reload any open Coursera pages.

Don't delete the folder after installation: the browser loads the extension from it.

## Updating

1. Download the archive of the new version from the [Releases](../../releases) page and unpack it.
2. Copy the files from the `study-helper` folder into the folder of your current version, replacing the old ones. Its path is shown in `chrome://extensions`: “Details” → “Loaded from”.
3. Click the circular arrow on the extension's card.
4. Reload any open Coursera pages.

Don't load the new version from a different folder: the browser will treat it as a separate extension. Your keys and saved answers won't move to it, and the old version will stay enabled.

## Setting up AI

AI features require your consent to data sharing and at least one API key. Gemini is the main service.

1. The “API keys” page opens after installation. You can open it later from the panel: “AI” → “API keys”.
2. Read what data goes where and click “I agree”.
3. Click “Get a key” next to the service you want and create a key on its website.
4. Paste the key, click “Save”, and allow the browser to access the service.

### Master password (optional)

On the keys page, open “Master password” → “Turn on”. Your keys will be stored encrypted.

- You need to enter the password on this page every time you start the browser and after the extension is reloaded or updated. AI features don't work until you do.
- To change the password, turn it off and turn it on again with a new one.

> [!IMPORTANT]
> **A forgotten password can't be recovered.** The “Forgot password” button deletes all keys, and you'll have to paste them again.

### Services

Gemini, Groq, Cerebras, OpenRouter, Mistral, SambaNova, NVIDIA, Hugging Face, and Cohere are supported. Each service sets its own limits and prices.

To let AI see the screen, turn on “AI sees the screen” and click the extension icon next to the address bar. This allows screenshots of the current tab.

## Controls

- `Alt+H` minimizes and restores the panel.
- Drag the panel by its title bar and resize it by its edges. Double-clicking the title bar restores its position and size.

## What the extension hides from Coursera

- “Complete the whole course” sends Coursera fake data: that a video was started, watched to 25, 50, and 75%, and finished. Readings are marked as completed even though they were never opened.
- On video pages, the extension always tells the site that the tab is visible and active, even if you have left it. Otherwise the player pauses the video. There is no separate setting for this: to turn it off, disable the extension.
- When watching in several windows, videos play at 3×, but the site sees no more than 2×.

Coursera may detect this and treat it as a violation. The risk is yours: your account, results, and certificates.

## Data and privacy

See the [privacy policy](PRIVACY.en.md) for the full text. In short:

- API keys are stored in the browser, in the extension's own database (IndexedDB), where Coursera pages and other sites can't read them. Each key is sent only to its own service.
- Without a master password, keys are not encrypted. With one, they are encrypted with AES-256-GCM, and the encryption key is derived from the password using PBKDF2 (600,000 iterations). The password itself is not saved.
- The master password protects the browser profile files but does not protect against malware on a running computer.
- If your keys were previously stored unencrypted, traces of them may remain in the browser's files for some time. To be completely sure, issue new keys after turning on the password and delete the old ones on the services' websites.
- Assignment text, and screenshots if that option is on, are sent to the AI services you choose. A screenshot may include anything visible in the tab, including your name.
- If you have saved several keys, one question may go to several services.
- Nothing is sent to AI services without your consent and permission to access them. You can withdraw consent on the keys page.
- The extension launches ungraded labs by itself, but only after you give the same consent. When it does, Coursera may give the lab's provider your ID, name, and email.
- The browser also stores saved quiz answers and panel settings.
- The request log is kept in the page's memory and disappears when the page is reloaded. It may contain your ID and answers, so don't publish it in full.

## Troubleshooting

- **No panel**: reload the page and press `Alt+H`. Check that the extension is enabled.
- **AI doesn't respond**: on the keys page, check your consent and access to the service, then the key and the service's limits. Try another level or add another key.
- **A video isn't credited**: check that you're logged in and enrolled in the course.
- **Coursera shows `too-many-requests`**: stop the run, wait, and start fewer windows.
- **It stopped working after a Coursera update**: the extension depends on the site's layout and internal requests, so changes to them can break it.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | extension description and permissions |
| `content.js`, `panel.css` | the panel and course page interaction |
| `background.js` | AI requests, window queue, notifications |
| `speed.js` | video speed, tab visibility reported to the site, and capture of progress requests |
| `options.html`, `options.js` | AI keys page |
| `memory.html`, `memory.js` | saved answers page |
| `keystore.js` | key storage and encryption |
| `memstore.js` | writing saved answers |
| `access.js` | consent and access to AI services |
| `lang.js`, `_locales` | interface language and English translation |
| `PRIVACY.en.md` | privacy policy |
| `DISCLAIMER.md` | disclaimer |

## License

[MIT](LICENSE). Please also read the [disclaimer](DISCLAIMER.md#disclaimer). This project is not affiliated with or endorsed by Coursera, Inc.
