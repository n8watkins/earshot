/**
 * Records this computer: your microphone on the left channel, the other people on the right.
 * Pieces go to the server every five seconds, so closing the tab loses almost nothing.
 */
export async function startRecording({ api, meetingId, title, onLevels, onEnd }) {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Recording this computer needs Chrome or Edge on a computer.');
  let call;
  try {
    call = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { suppressLocalAudioPlayback: false }, systemAudio: 'include' });
  } catch (error) {
    throw new Error(error.name === 'NotAllowedError' ? 'Nothing is being recorded. You closed the sharing window.' : `The browser could not share audio: ${error.message}`);
  }
  const streams = [call];
  const release = () => streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  let context;
  try {
    if (!call.getAudioTracks().length) {
      throw new Error('No sound was shared, so the other people would be missing. Try again and turn on "Also share audio" in the sharing window. If it is not offered, open the call in a Chrome tab and share that tab.');
    }
    let microphone;
    try {
      microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch {
      throw new Error('Earshot needs your microphone to record your side. Allow it in the address bar and try again.');
    }
    streams.push(microphone);

    context = new AudioContext();
    await context.resume();
    const merger = context.createChannelMerger(2);
    const out = new MediaStreamAudioDestinationNode(context, { channelCount: 2 });
    const meters = [microphone, call].map((stream, channel) => {
      const source = context.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      const meter = context.createAnalyser();
      source.connect(merger, 0, channel);
      source.connect(meter);
      return meter;
    });
    merger.connect(out);

    const meeting = await api('POST', '/api/recordings', { meetingId, title });
    const recorder = new MediaRecorder(out.stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 96_000 });

    let sending = Promise.resolve();
    const send = async (piece) => {
      for (let wait = 1000; ; wait = Math.min(wait * 2, 15_000)) {
        const response = await fetch(`/api/recordings/${meeting.id}/piece`, { method: 'POST', headers: { 'x-earshot': '1' }, body: piece }).catch(() => null);
        if (response?.ok) return;
        if (response && response.status < 500) throw new Error((await response.json()).error);
        await new Promise((resolve) => setTimeout(resolve, wait)); // server restarting: hold the piece and try again
      }
    };
    recorder.ondataavailable = (event) => {
      if (event.data.size) sending = sending.then(() => send(event.data)).catch((error) => console.error(error));
    };

    const samples = new Uint8Array(meters[0].fftSize);
    const ticker = setInterval(() => onLevels(meters.map((meter) => {
      meter.getByteTimeDomainData(samples);
      return Math.max(...samples.map((v) => Math.abs(v - 128))) / 128;
    })), 150);

    let stopping;
    const stop = () => (stopping ??= (async () => {
      clearInterval(ticker);
      await new Promise((resolve) => { recorder.onstop = resolve; recorder.stop(); });
      release();
      await context.close();
      await sending;
      let problem = null;
      try { await api('POST', `/api/recordings/${meeting.id}/finish`); } catch (error) { problem = error; }
      onEnd(meeting.id, problem);
    })());
    call.getTracks().forEach((track) => track.addEventListener('ended', stop));
    recorder.start(5000);
    return { id: meeting.id, title: meeting.title, startedAt: Date.now(), stop };
  } catch (error) {
    release();
    context?.close();
    throw error;
  }
}
