# Earshot

Earshot is becoming the part of [Scribe](https://github.com/n8watkins/scribe) that goes into your calls. Until that is built, it runs as the separate app described here. See [the plan](PLAN.md).

A private meeting notetaker for Google Meet and Zoom. It joins the calls on your calendar, records them, shows the transcript while people talk, and writes notes when the call ends. Transcripts and recordings are kept in the `data` folder on your computer.

## Start it

1. Install [Node.js](https://nodejs.org) 22.13 or newer.
2. Open a terminal in this folder and run:

   ```bash
   npm install
   ```

   ```bash
   npm start
   ```

3. Open http://localhost:4747 and choose **Settings**.

## Connect it

| What | Needed for | Where |
|---|---|---|
| Calendar address | Knowing when you have calls | Google Calendar settings, your calendar, "Secret address in iCal format" |
| Attendee key | The notetaker that joins calls | [app.attendee.dev](https://app.attendee.dev/accounts/signup/), then "API Keys" |
| Scribe with a Whisper model | "Record this computer", uploads, and calls without captions | [Scribe](https://github.com/n8watkins/scribe), then its Models page |
| Claude key | Summary, action items, questions (optional) | [platform.claude.com](https://platform.claude.com/settings/keys) |

Google Meet needs only the first two.

### Speech to text

Speech is turned into text on your computer, with no account or fee. Earshot finds the Whisper models you downloaded in Scribe and runs them with Scribe's own speech engine. Pick a model in Settings, or leave it on the most accurate one. A larger model is more accurate and slower, especially without a graphics card. Parakeet models are not used.

When a notetaker joins a call, the words you see live are Google's or Zoom's own captions. If a call had none, Earshot runs Whisper on the recording afterwards. To have that done for every call, set **Final transcript** in Settings to Whisper.

In computer recordings you are "You" and everyone else is "Others". Uploads have a single speaker, because Whisper can't tell voices apart. You can rename a speaker on the call's page.

Without Scribe, set `WHISPER_CLI` to a [whisper.cpp](https://github.com/ggml-org/whisper.cpp) `whisper-cli` program and `WHISPER_MODEL_DIR` to a folder of `ggml-*.bin` models.

### Zoom calls you host

1. At [marketplace.zoom.us](https://marketplace.zoom.us/), choose Develop, Build App, General App.
2. Under Features, Embed, turn on **Meeting SDK**.
3. In Attendee, open Settings, Credentials. Add the Zoom client ID and secret.
4. In your Zoom settings, turn on automated captions so words appear during the call.

### Zoom calls other people host

Zoom refuses notetakers it has not reviewed when someone outside your account hosts the call. Use **Record this computer** for these: join the call, press the button, share the call's tab or your screen, and turn on "Also share audio". It needs Chrome or Edge on a computer. Wear headphones so voices stay separate.

If you get your own Zoom app approved, turn on the matching switch in Settings. Zoom may also require an "on behalf of" token for these calls, which Earshot does not set up.

## Good to know

- Notetakers are booked up to 48 hours ahead, so a booked call is still recorded if your computer is off. Earshot collects it next time it runs. New or moved calls are only noticed while Earshot is running.
- On Google Meet the notetaker arrives as a guest, so someone usually has to let it in.
- The notetaker is visible and says in the chat that it is recording. Many places require everyone's consent, so ask first.
- Recordings made on this computer stay on it. Calls a notetaker joins are recorded by Attendee first. Only transcript text goes to Claude, and only if you add a key. Deleting a meeting here also asks Attendee to delete its copy.
- Claude notes use `claude-opus-5-6`, which requires Anthropic's 30-day data retention. You can change the model in Settings.
- Back up the `data` folder. It also holds your keys, so don't share it.

## Opening it from other devices

Earshot only answers on this computer. To run it on a server, set `HOST=0.0.0.0` and `APP_PASSWORD` (12 characters or more), and put it behind HTTPS. Every setting can also be given as an environment variable; the names are in `src/settings.js`.

## Tests

```bash
npm test
```

## License

[MIT](LICENSE)
