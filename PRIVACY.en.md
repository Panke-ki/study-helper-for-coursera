[Русский](PRIVACY.md) | **English**

# Privacy Policy

Study Helper for Coursera extension. Effective December 29, 2026.

The extension has no server of its own, no analytics, and no ads. The author does not receive or sell your data.

## What is sent to AI services

Data is sent only if you have given consent on the “API keys” page, saved a key for a service, and allowed access to it. It is sent when you use AI features, and also when auto-skip or watching in several windows comes across a question inside a video.

| Data | Recipient |
| --- | --- |
| Assignment text, questions and answer options, and page text needed for the answer | The services whose keys you have saved. If one doesn't respond, the same question may go to the next |
| A screenshot of the visible part of the tab, if “AI sees the screen” is on | Gemini, or OpenRouter if Gemini fails. The other services may also receive a text description of the screenshot |
| API key | Only the service it belongs to |

Screenshots and page text may include your name and other personal data.

Possible recipients: Google Gemini, Groq, Cerebras, OpenRouter, Mistral, SambaNova, NVIDIA, Hugging Face, and Cohere. OpenRouter and Hugging Face may pass the request on to model owners. How long data is kept and how it is used, including for model training, depends on the service's own terms and your plan.

## What is sent to Coursera

The extension works in the account you are logged in to. It reads course pages and sends requests to Coursera on your behalf, such as progress updates. These requests use cookies and tokens already present on the page. They are not shared with AI services or the author.

Some of this data is not true:

- “Complete the whole course” sends fake viewing records for videos that were not played and marks readings as completed that were not opened. These records are tied to your account;
- on video pages, the site is always told that the tab is visible and active, even when it isn't;
- when watching in several windows, the site sees a speed of no more than 2×, although videos play at 3×.

Consent on the “API keys” page does not affect this: the records are sent when you click the button, and the tab is reported as active for as long as the extension is enabled. The extension cannot delete these records from Coursera.

## What is sent to lab providers

An ungraded lab may run on a third-party website. When it is launched, Coursera may give that website your account ID, name, and email. The course author decides what is shared. After that, the website's own rules apply.

Without your consent on the “API keys” page, the extension does not launch labs. Once you give it, the extension launches them by itself, without asking each time: during auto-skip and when you click “Skip and go on”, “Start”, or “Complete the whole course”. Before launching, it ticks the checkbox next to the launch button for you. Usually this means you agree to use the app responsibly, but Coursera sets the text, and it may include your consent to share this data. If you don't want to share this data, don't give consent, or withdraw it. AI features will then stop working too, because the consent covers both.

## What is stored in the browser

- API keys, optionally encrypted;
- saved quiz answers;
- a record of your consent and the panel settings.

The request log is off by default and disappears when the page is reloaded.

## How to delete your data

- **A key and access to its service:** the “Delete” button on the “API keys” page.
- **Consent:** the “Withdraw consent” button on the same page. Data will no longer be sent to AI services, and the extension will stop launching labs. Saved keys will remain in the browser.
- **Saved answers:** “More” tab → “Show” → “Clear all…”.
- **All extension storage:** remove the extension. The panel's position, size, and theme are stored in Coursera's site data and will be deleted when you clear the data for that site.

Data already sent to an AI service or a lab provider is deleted according to that service's rules.

## Changes and questions

If data starts being shared in a new way, the extension will ask for your consent again. You can ask questions in the Issues section of the project repository. Do not post keys, logs, or personal data there.
