import { useRef, useState } from "react";

const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
export const canListen = !!Recognition;

const BLOCKED = "Microphone access is blocked here. Allow it in your browser settings, or open this page in Chrome or Edge.";
const MIC_ERRORS: Record<string, string> = {
  "not-allowed": BLOCKED, "service-not-allowed": BLOCKED,
  "audio-capture": "No microphone was found. Check that one is connected and turned on.",
  network: "This browser could not reach its speech service. Try Chrome or Edge, and check your connection.",
};

const SAVED_MIC = "twiggy-mic";
const SILENCE = 0.01; // peak level, 0 to 1. A working mic picks up more than this even from quiet speech.

/** Opens the chosen mic and keeps track of the loudest sound, so "no speech" can be explained. */
async function openMic(deviceId: string) {
  const ask = (audio: MediaTrackConstraints | boolean) => navigator.mediaDevices.getUserMedia({ audio });
  const stream = deviceId
    ? await ask({ deviceId: { exact: deviceId } }).catch((e) => { if (e.name === "NotAllowedError") throw e; return ask(true); }) // it may be unplugged
    : await ask(true);
  const track = stream.getAudioTracks()[0];
  const audio = new AudioContext();
  void audio.resume();
  const meter = audio.createAnalyser();
  audio.createMediaStreamSource(stream).connect(meter);
  const samples = new Float32Array(meter.fftSize);
  let peak = 0;
  const timer = setInterval(() => { meter.getFloatTimeDomainData(samples); for (const x of samples) peak = Math.max(peak, Math.abs(x)); }, 40);
  return {
    track, peak: () => peak,
    close: () => { clearInterval(timer); stream.getTracks().forEach((t) => t.stop()); void audio.close(); },
  };
}

/** Speech in, using the browser's own recogniser. en-IN also copes with Hinglish. onText gets the words so far, then the final text. */
export function useMic(onText: (text: string, final: boolean) => void, onError: (msg: string) => void) {
  const [listening, setListening] = useState(false);
  /** Filled after a failed try, so the user can pick another microphone. */
  const [mics, setMics] = useState<{ id: string; label: string }[]>([]);
  const [micId, setMicId] = useState(() => localStorage.getItem(SAVED_MIC) ?? "");
  const rec = useRef<any>(null);
  const starting = useRef(false);
  const latest = useRef({ onText, onError });
  latest.current = { onText, onError }; // the page may have changed since the mic was started

  const chooseMic = (id: string) => { setMicId(id); localStorage.setItem(SAVED_MIC, id); };

  const toggle = async () => {
    if (listening) return rec.current?.stop();
    if (starting.current) return;
    starting.current = true;
    window.speechSynthesis?.cancel();
    let mic: Awaited<ReturnType<typeof openMic>>;
    try { mic = await openMic(micId); } catch (e) {
      const name = (e as Error).name;
      return latest.current.onError(name === "NotAllowedError" ? BLOCKED : name === "NotFoundError" ? MIC_ERRORS["audio-capture"]
        : "The microphone could not be opened. Another app may be using it.");
    } finally { starting.current = false; }

    const notHeard = async () => {
      const silent = mic.peak() < SILENCE;
      const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput" && !["default", "communications"].includes(d.deviceId));
      setMics(inputs.map((d) => ({ id: d.deviceId, label: d.label })));
      latest.current.onError(silent
        ? `No sound is coming from "${mic.track.label}". It may be muted, or it may be the wrong microphone.`
        : `I heard sound from "${mic.track.label}" but could not make out any words. Please try again, a little closer to the mic.`);
    };
    const r = new Recognition();
    r.lang = "en-IN";
    r.interimResults = true;
    let settled = false; // a final text or an error was reported
    r.onresult = (e: any) => {
      const all = Array.from(e.results as ArrayLike<any>);
      const final = all.every((x) => x.isFinal);
      if (final) { settled = true; setMics([]); }
      latest.current.onText(all.map((x) => x[0].transcript).join("").trim(), final);
    };
    r.onerror = (e: any) => {
      settled = true;
      if (e.error === "no-speech") void notHeard();
      else if (e.error !== "aborted") latest.current.onError(MIC_ERRORS[e.error] ?? "Voice input did not work. Please type instead.");
    };
    r.onend = () => { setListening(false); if (!settled) void notHeard(); mic.close(); };
    rec.current = r;
    // Newer browsers listen to the track we pass, which is the mic we measure. Older ones ignore it and use the system default.
    try { r.start(mic.track); setListening(true); } catch { mic.close(); latest.current.onError("Voice input could not start. Please try again."); }
  };
  return { listening, toggle, mics, micId, chooseMic };
}

export function speak(text: string) {
  if (!window.speechSynthesis || !text.trim()) return;
  const u = new SpeechSynthesisUtterance(text.replace(/[*_#]/g, "").replace(/₹\s?/g, "rupees "));
  u.lang = /[\u0900-\u097F]/.test(text) ? "hi-IN" : "en-IN";
  window.speechSynthesis.cancel();
  window.speechSynthesis.speak(u);
}
