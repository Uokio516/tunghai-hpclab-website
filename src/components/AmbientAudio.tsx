import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, Music2, Pause, Play, Volume2, VolumeX, X } from "lucide-react";
import { useLocale } from "../lib/locale";

// Original compositions. Audio starts only after a user click.
// File tracks are rendered from our own MIDI with the FluidR3_GM soundfont (MIT licence);
// synth tracks are generated live with Web Audio.
type Chord = { bass: number; keys: readonly number[]; melody: readonly number[] };
type Style = "swing" | "rain" | "bossa" | "waltz";
type SynthTrack = { id: string; name: string; mood: string; moodEn: string; bpm: number; style: Style; chords: readonly Chord[] };
type FileTrack = { id: string; name: string; mood: string; moodEn: string; src: string };
type Track = SynthTrack | FileTrack;
const VOLUME_KEY = "hpclab-cafe-volume";
const TRACK_KEY = "hpclab-cafe-track";
// The synthesized notes peak far below full scale; lift the mix before compression.
const MASTER_LEVEL = 4;
// File tracks are loudness-normalised near full scale; undo most of the synth make-up gain.
const FILE_TRIM = 0.3;
const TRACKS: readonly Track[] = [
  { id: "late-night-study", name: "Late Night Study", mood: "深夜讀書", moodEn: "Piano trio", src: "/audio/late-night-study.mp3" },
  { id: "autumn-street", name: "Autumn Street", mood: "秋日街角", moodEn: "Swing", src: "/audio/autumn-street.mp3" },
  { id: "sunday-bossa", name: "Sunday Bossa", mood: "星期天巴薩", moodEn: "Bossa nova", src: "/audio/sunday-bossa.mp3" },
  { id: "cafe-session", name: "Café Session", mood: "柔和爵士", moodEn: "Soft jazz", bpm: 76, style: "swing", chords: [
    { bass: 36, keys: [60, 64, 67, 71, 74], melody: [76, 79, 74, 71] },
    { bass: 45, keys: [60, 64, 67, 71, 76], melody: [76, 72, 79, 74] },
    { bass: 38, keys: [60, 64, 65, 69, 72], melody: [77, 76, 72, 69] },
    { bass: 43, keys: [59, 62, 65, 69, 76], melody: [74, 76, 71, 69] },
    { bass: 40, keys: [59, 62, 64, 67, 71], melody: [74, 71, 76, 67] },
    { bass: 45, keys: [61, 64, 67, 69, 73], melody: [76, 73, 69, 67] },
    { bass: 38, keys: [60, 64, 65, 69, 72], melody: [72, 76, 77, 69] },
    { bass: 43, keys: [59, 62, 65, 69, 76], melody: [71, 74, 76, 69] },
  ] },
  { id: "rainy-window", name: "Rainy Window", mood: "雨窗慢拍", moodEn: "Rainy-day beats", bpm: 68, style: "rain", chords: [
    { bass: 38, keys: [57, 60, 64, 65, 69], melody: [72, 76, 69, 65] },
    { bass: 43, keys: [58, 62, 65, 69, 72], melody: [74, 69, 77, 72] },
    { bass: 48, keys: [58, 62, 64, 67, 72], melody: [76, 74, 72, 67] },
    { bass: 41, keys: [57, 60, 64, 67, 72], melody: [72, 76, 79, 76] },
    { bass: 46, keys: [57, 60, 62, 65, 69], melody: [72, 69, 65, 74] },
    { bass: 40, keys: [55, 59, 62, 65, 69], melody: [71, 74, 69, 65] },
    { bass: 45, keys: [55, 59, 60, 64, 67], melody: [72, 71, 67, 76] },
    { bass: 38, keys: [57, 60, 64, 65, 69], melody: [69, 72, 76, 72] },
  ] },
  { id: "bossa-afternoon", name: "Bossa Afternoon", mood: "午後巴薩", moodEn: "Afternoon bossa", bpm: 94, style: "bossa", chords: [
    { bass: 41, keys: [57, 60, 64, 67, 72], melody: [72, 76, 79, 76] },
    { bass: 43, keys: [58, 62, 65, 69, 72], melody: [74, 77, 81, 77] },
    { bass: 48, keys: [58, 62, 64, 67, 72], melody: [76, 79, 74, 72] },
    { bass: 41, keys: [57, 60, 64, 67, 72], melody: [69, 72, 76, 79] },
    { bass: 38, keys: [57, 60, 64, 65, 69], melody: [72, 76, 77, 76] },
    { bass: 43, keys: [58, 62, 65, 69, 72], melody: [74, 77, 72, 69] },
    { bass: 48, keys: [58, 62, 64, 67, 72], melody: [76, 79, 74, 72] },
    { bass: 41, keys: [57, 60, 64, 67, 72], melody: [72, 76, 79, 84] },
  ] },
  { id: "midnight-waltz", name: "Midnight Waltz", mood: "夜色圓舞曲", moodEn: "Midnight waltz", bpm: 72, style: "waltz", chords: [
    { bass: 39, keys: [58, 62, 63, 67, 70], melody: [75, 79, 82, 79] },
    { bass: 46, keys: [57, 60, 62, 65, 69], melody: [74, 77, 81, 77] },
    { bass: 43, keys: [58, 62, 65, 69, 72], melody: [77, 74, 72, 69] },
    { bass: 48, keys: [58, 62, 63, 67, 70], melody: [75, 79, 82, 79] },
    { bass: 41, keys: [57, 60, 63, 67, 69], melody: [72, 75, 79, 75] },
    { bass: 46, keys: [57, 60, 62, 65, 69], melody: [74, 77, 81, 77] },
    { bass: 39, keys: [58, 62, 63, 67, 70], melody: [75, 79, 82, 87] },
    { bass: 46, keys: [57, 60, 62, 65, 69], melody: [81, 77, 74, 70] },
  ] },
];

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

function playKey(ctx: AudioContext, destination: AudioNode, midi: number, at: number, length: number, strength: number) {
  const envelope = ctx.createGain();
  envelope.gain.setValueAtTime(0.0001, at);
  envelope.gain.exponentialRampToValueAtTime(strength, at + 0.018);
  envelope.gain.exponentialRampToValueAtTime(strength * 0.38, at + 0.17);
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + length);
  envelope.connect(destination);
  const fundamental = ctx.createOscillator();
  fundamental.type = "sine";
  fundamental.frequency.value = hz(midi);
  fundamental.connect(envelope);
  const shimmer = ctx.createOscillator();
  shimmer.type = "sine";
  shimmer.frequency.value = hz(midi) * 2.01;
  const shimmerGain = ctx.createGain();
  shimmerGain.gain.value = 0.13;
  shimmer.connect(shimmerGain);
  shimmerGain.connect(envelope);
  fundamental.start(at);
  shimmer.start(at);
  fundamental.stop(at + length + 0.02);
  shimmer.stop(at + length + 0.02);
  fundamental.onended = () => { fundamental.disconnect(); shimmer.disconnect(); shimmerGain.disconnect(); envelope.disconnect(); };
}

function playBass(ctx: AudioContext, destination: AudioNode, midi: number, at: number) {
  const osc = ctx.createOscillator();
  osc.type = "triangle";
  osc.frequency.setValueAtTime(hz(midi) * 1.012, at);
  osc.frequency.exponentialRampToValueAtTime(hz(midi), at + 0.045);
  const envelope = ctx.createGain();
  envelope.gain.setValueAtTime(0.0001, at);
  envelope.gain.exponentialRampToValueAtTime(0.075, at + 0.012);
  envelope.gain.exponentialRampToValueAtTime(0.0001, at + 0.48);
  osc.connect(envelope);
  envelope.connect(destination);
  osc.start(at);
  osc.stop(at + 0.5);
  osc.onended = () => { osc.disconnect(); envelope.disconnect(); };
}

function createBrushBuffer(ctx: AudioContext) {
  const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * 0.09), ctx.sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < channel.length; i++) channel[i] = (Math.random() * 2 - 1) * (1 - i / channel.length);
  return buffer;
}

function playBrush(ctx: AudioContext, destination: AudioNode, buffer: AudioBuffer, at: number, strength: number) {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  const filter = ctx.createBiquadFilter();
  filter.type = "highpass";
  filter.frequency.value = 4600;
  const gain = ctx.createGain();
  gain.gain.value = strength;
  source.connect(filter);
  filter.connect(gain);
  gain.connect(destination);
  source.start(at);
  source.onended = () => { source.disconnect(); filter.disconnect(); gain.disconnect(); };
}

function arrange(ctx: AudioContext, master: GainNode, track: SynthTrack): () => void {
  const eighth = 30 / track.bpm;
  const stepsPerBar = track.style === "waltz" ? 6 : 8;
  const startedAt = ctx.currentTime;
  const trackGain = ctx.createGain();
  trackGain.gain.setValueAtTime(0.0001, startedAt);
  trackGain.gain.linearRampToValueAtTime(1, startedAt + 0.35);
  trackGain.connect(master);
  const bus = ctx.createGain();
  bus.connect(trackGain);
  const delay = ctx.createDelay(0.6);
  delay.delayTime.value = eighth * 0.75;
  const feedback = ctx.createGain();
  feedback.gain.value = track.style === "rain" ? 0.23 : 0.16;
  const tone = ctx.createBiquadFilter();
  tone.type = "lowpass";
  tone.frequency.value = track.style === "rain" ? 1100 : 1800;
  const wet = ctx.createGain();
  wet.gain.value = track.style === "rain" ? 0.22 : 0.16;
  bus.connect(delay);
  delay.connect(tone);
  tone.connect(feedback);
  feedback.connect(delay);
  tone.connect(wet);
  wet.connect(trackGain);

  const brush = createBrushBuffer(ctx);
  let step = 0;
  let nextAt = ctx.currentTime + 0.08;
  const schedule = () => {
    while (nextAt < ctx.currentTime + 0.32) {
      const inBar = step % stepsPerBar;
      const bar = Math.floor(step / stepsPerBar);
      const chord = track.chords[bar % track.chords.length];
      if (track.style === "swing") {
        if (inBar === 0) {
          chord.keys.forEach((note, index) => playKey(ctx, bus, note, nextAt + index * 0.022, eighth * 6, 0.031));
          playBass(ctx, bus, chord.bass, nextAt);
        }
        if (inBar === 4) {
          playKey(ctx, bus, chord.keys[1], nextAt, eighth * 2.8, 0.024);
          playKey(ctx, bus, chord.keys[3], nextAt + 0.02, eighth * 2.8, 0.022);
          playBass(ctx, bus, chord.bass + 7, nextAt);
        }
        if (inBar === 2 || inBar === 5 || (inBar === 7 && bar % 2 === 0)) {
          playKey(ctx, bus, chord.melody[(bar + inBar) % chord.melody.length], nextAt + (inBar === 5 ? 0.04 : 0), eighth * 1.5, 0.042);
        }
        if (inBar % 2 === 1) playBrush(ctx, bus, brush, nextAt + 0.045, 0.012);
        if (inBar === 0 || inBar === 4) playBrush(ctx, bus, brush, nextAt, 0.008);
      } else if (track.style === "rain") {
        if (inBar === 0) {
          chord.keys.forEach((note, index) => playKey(ctx, bus, note, nextAt + index * 0.06, eighth * 7.5, 0.021));
          playBass(ctx, bus, chord.bass, nextAt);
        }
        if (inBar === 4) playBass(ctx, bus, chord.bass + 7, nextAt);
        if (inBar === 3 || (inBar === 6 && bar % 2 === 0)) {
          playKey(ctx, bus, chord.melody[(bar + inBar) % chord.melody.length], nextAt, eighth * 2.4, 0.028);
        }
        if (inBar === 3 || inBar === 7) playBrush(ctx, bus, brush, nextAt, 0.006);
      } else if (track.style === "bossa") {
        if (inBar === 0 || inBar === 4) playBass(ctx, bus, chord.bass + (inBar === 4 ? 7 : 0), nextAt);
        if (inBar === 0 || inBar === 3 || inBar === 6) {
          chord.keys.slice(1).forEach((note, index) => playKey(ctx, bus, note, nextAt + index * 0.013, eighth * 2.2, 0.018));
        }
        if (inBar === 2 || inBar === 5 || (inBar === 7 && bar % 2 === 1)) {
          playKey(ctx, bus, chord.melody[(bar + inBar) % chord.melody.length], nextAt, eighth * 1.4, 0.034);
        }
        if (inBar === 2 || inBar === 6) playBrush(ctx, bus, brush, nextAt, 0.01);
      } else {
        if (inBar === 0) playBass(ctx, bus, chord.bass, nextAt);
        if (inBar === 0 || inBar === 2 || inBar === 4) {
          chord.keys.slice(inBar === 0 ? 0 : 1).forEach((note, index) => playKey(ctx, bus, note, nextAt + index * 0.025, eighth * (inBar === 0 ? 5 : 1.7), inBar === 0 ? 0.019 : 0.013));
        }
        if (inBar === 3 || (inBar === 5 && bar % 2 === 0)) {
          playKey(ctx, bus, chord.melody[(bar + inBar) % chord.melody.length], nextAt, eighth * 2, 0.032);
        }
        if (inBar === 2 || inBar === 4) playBrush(ctx, bus, brush, nextAt, 0.006);
      }
      step++;
      nextAt += eighth;
    }
  };
  schedule();
  const timer = window.setInterval(schedule, 80);
  return () => {
    window.clearInterval(timer);
    trackGain.gain.cancelScheduledValues(ctx.currentTime);
    trackGain.gain.setValueAtTime(Math.min(1, Math.max(0.0001, (ctx.currentTime - startedAt) / 0.35)), ctx.currentTime);
    trackGain.gain.linearRampToValueAtTime(0.0001, ctx.currentTime + 0.3);
    window.setTimeout(() => {
      bus.disconnect(); delay.disconnect(); tone.disconnect(); feedback.disconnect(); wet.disconnect(); trackGain.disconnect();
    }, 700);
  };
}


type Playback = { stop: () => void; pause: () => void; resume: () => Promise<void> };

function playFile(ctx: AudioContext, master: GainNode, track: FileTrack): Playback {
  const element = new Audio(track.src);
  element.loop = true;
  element.preload = "auto";
  const source = ctx.createMediaElementSource(element);
  const trim = ctx.createGain();
  const now = ctx.currentTime;
  trim.gain.setValueAtTime(0.0001, now);
  trim.gain.linearRampToValueAtTime(FILE_TRIM, now + 0.6);
  source.connect(trim);
  trim.connect(master);
  void element.play().catch(() => {});
  return {
    stop: () => {
      const at = ctx.currentTime;
      trim.gain.cancelScheduledValues(at);
      trim.gain.setValueAtTime(trim.gain.value, at);
      trim.gain.linearRampToValueAtTime(0.0001, at + 0.3);
      window.setTimeout(() => { element.pause(); element.removeAttribute("src"); element.load(); source.disconnect(); trim.disconnect(); }, 350);
    },
    pause: () => element.pause(),
    resume: () => element.play(),
  };
}

function startTrack(ctx: AudioContext, master: GainNode, track: Track): Playback {
  if ("src" in track) return playFile(ctx, master, track);
  const stop = arrange(ctx, master, track);
  return { stop, pause: () => {}, resume: async () => {} };
}

export function AmbientAudio() {
  const { t, language } = useLocale();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const masterRef = useRef<GainNode | null>(null);
  const playbackRef = useRef<Playback>({ stop: () => {}, pause: () => {}, resume: async () => {} });
  const changingRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [trackIndex, setTrackIndex] = useState(() => Math.max(0, TRACKS.findIndex(track => track.id === localStorage.getItem(TRACK_KEY))));
  const trackIndexRef = useRef(trackIndex);
  const [volume, setVolume] = useState(() => {
    const saved = localStorage.getItem(VOLUME_KEY);
    const stored = saved === null ? NaN : Number(saved);
    return Number.isFinite(stored) && stored >= 0 && stored <= 1 ? stored : 0.9;
  });
  const lastNonZeroVolumeRef = useRef(volume > 0 ? volume : 0.9);

  useEffect(() => () => { playbackRef.current.stop(); void ctxRef.current?.close(); }, []);
  useEffect(() => {
    if (!panelOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setPanelOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPanelOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [panelOpen]);

  const toggle = async () => {
    if (changingRef.current) return;
    changingRef.current = true;
    setBusy(true);
    setError("");
    let pendingContext: AudioContext | null = null;
    try {
      if (ctxRef.current) {
        const ctx = ctxRef.current;
        if (playing) {
          playbackRef.current.pause();
          await ctx.suspend();
          setPlaying(false);
        } else {
          await ctx.resume();
          if (ctx.state !== "running") throw new Error(t("音訊尚未啟用，請再按一次播放。", "Audio could not start. Please press play again."));
          await playbackRef.current.resume();
          setPlaying(true);
        }
        return;
      }
      const AudioContextClass = window.AudioContext || (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextClass) throw new Error(t("此瀏覽器不支援背景音樂。", "This browser does not support background music."));
      const ctx = new AudioContextClass();
      pendingContext = ctx;
      await ctx.resume();
      if (ctx.state !== "running") { await ctx.close(); throw new Error(t("音訊尚未啟用，請再按一次播放。", "Audio could not start. Please press play again.")); }
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -18;
      compressor.ratio.value = 2.5;
      compressor.connect(ctx.destination);
      const master = ctx.createGain();
      master.gain.value = MASTER_LEVEL * volume;
      master.connect(compressor);
      playbackRef.current = startTrack(ctx, master, TRACKS[trackIndexRef.current]);
      ctxRef.current = ctx;
      masterRef.current = master;
      pendingContext = null;
      setPlaying(true);
    } catch (cause) {
      await pendingContext?.close().catch(() => {});
      setError(cause instanceof Error ? cause.message : t("播放失敗，請再試一次。", "Playback failed. Please try again."));
    } finally {
      setBusy(false);
      changingRef.current = false;
    }
  };

  const selectTrack = (index: number) => {
    if (index === trackIndexRef.current) {
      if (!playing) void toggle();
      return;
    }
    trackIndexRef.current = index;
    setTrackIndex(index);
    localStorage.setItem(TRACK_KEY, TRACKS[index].id);
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (ctx && master) {
      playbackRef.current.stop();
      playbackRef.current = startTrack(ctx, master, TRACKS[index]);
    }
    if (!playing) void toggle();
  };

  const changeVolume = (next: number) => {
    const value = Math.max(0, Math.min(1, next));
    if (value > 0) lastNonZeroVolumeRef.current = value;
    setVolume(value);
    localStorage.setItem(VOLUME_KEY, String(value));
    const ctx = ctxRef.current;
    const master = masterRef.current;
    if (ctx && master) master.gain.setTargetAtTime(MASTER_LEVEL * value, ctx.currentTime, 0.04);
  };

  const selectedTrack = TRACKS[trackIndex];
  return createPortal(
    <div ref={rootRef} className="ambient-audio-root cafe-audio" aria-label={t("背景音樂控制器", "Background music controls")}>
      {panelOpen && <section id="cafe-audio-panel" className="cafe-audio-panel" aria-label={t("音樂與音量設定", "Music and volume settings")}>
        <div className="cafe-audio-heading">
          <span className="cafe-audio-art" aria-hidden="true"><Music2 size={20} /></span>
          <div><small>HPC LAB RADIO</small><strong>{selectedTrack.name}</strong><span>{language === "en" ? selectedTrack.moodEn : selectedTrack.mood} · {t("無人聲", "Instrumental")}</span></div>
          <button type="button" className="cafe-audio-close" onClick={() => setPanelOpen(false)} aria-label={t("關閉音樂設定", "Close music settings")}><X size={18} /></button>
        </div>
        <button type="button" className="cafe-audio-play" onClick={toggle} disabled={busy} aria-label={playing ? t("暫停背景音樂", "Pause background music") : t("播放背景音樂", "Play background music")}>
          {playing ? <Pause size={17} fill="currentColor" /> : <Play size={17} fill="currentColor" />}
          <span>{busy ? t("載入中…", "Loading…") : playing ? t("暫停音樂", "Pause music") : t("播放音樂", "Play music")}</span>
        </button>
        <div className="cafe-audio-track-label">{t("選擇曲目", "Choose a track")}</div>
        <div className="cafe-audio-tracks" aria-label={t("選擇背景音樂", "Choose background music")}>
          {TRACKS.map((track, index) => <button key={track.id} type="button" className="cafe-audio-track" aria-pressed={index === trackIndex} onClick={() => selectTrack(index)}>
            <strong>{track.name}</strong><small>{language === "en" ? track.moodEn : track.mood}</small>
          </button>)}
        </div>
        <div className="cafe-audio-volume-row">
          <button type="button" className="cafe-audio-mute" onClick={() => changeVolume(volume === 0 ? lastNonZeroVolumeRef.current : 0)} aria-label={volume === 0 ? t("取消靜音", "Unmute") : t("靜音", "Mute")}>{volume === 0 ? <VolumeX size={18} /> : <Volume2 size={18} />}</button>
          <label className="cafe-audio-volume"><span>{t("音量", "Volume")}</span><input type="range" min="0" max="100" step="1" value={Math.round(volume * 100)} onChange={event => changeVolume(Number(event.target.value) / 100)} aria-label={t("背景音樂音量", "Background music volume")} /></label>
          <output className="cafe-audio-volume-value">{Math.round(volume * 100)}%</output>
        </div>
      </section>}
      <div className="cafe-audio-dock">
        <button type="button" className="cafe-audio-dock-play" onClick={toggle} disabled={busy} aria-label={playing ? t("暫停背景音樂", "Pause background music") : t("播放背景音樂", "Play background music")}>{playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" />}</button>
        <button type="button" className="cafe-audio-dock-open" onClick={() => setPanelOpen(open => !open)} aria-expanded={panelOpen} aria-controls="cafe-audio-panel" aria-label={panelOpen ? t("收合音樂設定", "Collapse music settings") : t("展開音樂設定", "Expand music settings")}>
          <span className="cafe-audio-dock-text"><strong>{selectedTrack.name}</strong><small>{busy ? t("載入中…", "Loading…") : volume === 0 ? t("已靜音 · 點此調音量", "Muted · Adjust volume") : playing ? t("播放中 · 點此選歌", "Playing · Choose a track") : t("背景音樂 · 點此選歌", "Background music · Choose a track")}</small></span>
          {panelOpen ? <ChevronDown size={17} /> : <ChevronUp size={17} />}
        </button>
      </div>
      {error && <p className="cafe-audio-error" role="alert">{error}</p>}
    </div>,
    document.body,
  );
}
