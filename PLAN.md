# Earshot plan

Earshot is the part of [Scribe](https://github.com/n8watkins/scribe) that goes into your calls. It is not a second notetaking app. Scribe records, turns speech into text, keeps the history and writes the notes. Earshot tells Scribe that a call is happening, what it is called and who is talking, and it can send a notetaker when you can't be there.

Nothing in this plan is built yet, except the stand-alone app described under "Today's app".

## How it fits together

```mermaid
flowchart LR
  subgraph PC["Your PC"]
    Call["Meet or Zoom in Chrome"] --> Ext["Earshot extension"]
    Ext -- "call started, title, who is talking" --> Scribe
    Mic["Your microphone"] -- "Me" --> Scribe
    Sound["The PC's sound"] -- "Them" --> Scribe
    Scribe --> History["Transcript, search, notes"]
  end
  Bot["Earshot notetaker (optional)"] -- "recording and names" --> Scribe
```

| Part | Job | Where it runs |
|---|---|---|
| Scribe | Records both sides, runs Whisper, stores and searches calls, writes notes | Your PC |
| Earshot extension | Sits in the call page. Notices the start and end, reads the title and names, shows a record button | Chrome or Edge on your PC |
| Earshot notetaker | Joins as an extra participant when you can't, or when the PC is off | A service, optional, built last |

## Rules

1. **Local first.** Speech becomes text on your PC with Scribe's own models. No Deepgram or other paid transcription service.
2. **One recorder.** Only Scribe records sound on the PC, so a call is never saved twice.
3. **Works without the extension.** Scribe can still record a call by itself. You lose the names and the title, not the transcript.
4. **People know.** Scribe asks whether everyone agreed before it records, and shows a mark while it does.
5. **The extension sees little.** It runs only on Meet and Zoom pages, talks only to Scribe on the same PC, and never handles sound.

## The extension

It sends Scribe four messages: the call started (service and title), who is in it, who is talking from when to when, and the call ended. Scribe answers with recording, paused or off, so the button in the call always shows the truth.

- **Names:** Scribe hears everyone else as one track, "Them". It matches each sentence to whoever the page showed as talking at that moment. If the page doesn't say, the label stays "Them".
- **Connection:** Chrome's native messaging, a direct line between one extension and one program on the PC. Scribe's installer sets it up, and only the Earshot extension may use it. Scribe's existing local connection is read-only, so it can't be used for this.

What it can and can't reach:

| Call | Start and end | Names |
|---|---|---|
| Google Meet in Chrome or Edge | Extension | Yes, if the trial passes |
| Zoom in the browser | Extension | Yes, if the trial passes |
| Zoom's desktop app, Discord, others | Scribe notices the microphone being used | No, "Me" and "Them" |

The names come from Meet's and Zoom's own pages, which can change without warning. That can cost names, but never the recording.

## Build order

Code for steps 1 to 4 goes into the Scribe repository through pull requests, with the extension in `integrations/earshot`, so both are released together.

| Step | What gets built | Done when |
|---|---|---|
| 1. Extension trial | A small extension that only writes down the start, end, names and talking times. Doesn't touch Scribe, so it can start now | On one real Meet call and one Zoom browser call, start and end are right, and at least 9 of 10 sentences get the right name |
| 2. Scribe records calls | Microphone as "Me", the PC's sound as "Them", the prompt, Whisper after or during the call | A headset call shows both sides correctly in one conversation, on Meet and on the Zoom desktop app |
| 3. Connect them | The four messages, the button in the call, names in the transcript | Pressing record in the call starts Scribe, and closing Chrome mid-call loses nothing |
| 4. Calendar and notes | Title and guests from the calendar, a reminder before the call, then summary, decisions and to-dos in Scribe | A booked call ends with a titled transcript and notes without typing anything |
| 5. Notetaker | Its recordings go into Scribe's history and are transcribed there | A call you skipped appears in Scribe like any other |

If the names fail in step 1, skip the extension and build steps 2 and 4 without it.

Before building step 5, compare a hosted service (Attendee, which today's app uses) with running the notetaker on your own PC. The PC version would be free and private, but only works while the PC is on.

## Today's app

The stand-alone Earshot in this repository keeps working as a stopgap until step 4, and holds the notetaker until step 5. It gets fixes but no new features. After that, this repository is archived.

| Today | What happens to it |
|---|---|
| "Record this computer" and uploads | Replaced by Scribe in step 2 |
| Whisper through Scribe's engine | Already the same engine; the glue code goes |
| Matching sentences to who was talking | Rebuilt in Scribe in step 3 |
| Reading the calendar and finding call links | Rebuilt in Scribe in step 4 |
| Notes and questions about a call | Rebuilt in Scribe in step 4 |
| History, search and settings pages | Dropped; Scribe has its own |
| Notetaker through Attendee | Moved in step 5 if it still earns its place |

Scribe is written in Rust and this app in JavaScript, so the rules and tests carry over, not the code.

## Still to decide

- **Which calls start by themselves?** Suggested: Scribe asks each time, except for repeating calls you have marked as agreed by everyone.
- **Is the notetaker worth it?** Decide after a few weeks of step 3, when it's clear how many calls you miss.

## Not proven yet

- Whether Meet's and Zoom's pages show who is talking reliably enough. Step 1 answers this.
- Today's app has not joined a real call, and its Whisper support has been tested only with a stand-in for the Whisper program.
