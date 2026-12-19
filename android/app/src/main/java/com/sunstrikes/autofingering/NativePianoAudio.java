package com.sunstrikes.autofingering;

import android.content.Context;
import android.content.res.AssetManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.os.Build;
import android.os.Process;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 独立的 Android 原生 PCM 音频后端。
 *
 * 架构：
 *   1. 高优先级音频线程独占一个 AudioTrack（48 kHz / 单声道 / 16-bit，LOW_LATENCY 模式）；
 *   2. 启动时后台读取预解码的原始 Web Splendid Grand 三角钢琴 PCM（60 个采样，约 38 MB），全部放在 PCM 内存中；
 *   3. 256 帧为一块，在 float 累加器中进行无分配混音（固定 Voice 池 + 原始类型事件队列）；
 *   4. 每个 Voice 有 2 ms 起音、自然余弦释音；stopAll 不再瞬删 Voice，而是做 8 ms 快速淡出；
 *   5. 输出总线：0.60 主增益 → 一阶 DC 阻断 → 峰值包络检测的 attack/release 限幅 → 最终软限幅；
 *   6. 所有音频 I/O 只在这一个 AudioTrack 上完成，不经过 WebView / Web Audio / smplr / SoundPool。
 */
public final class NativePianoAudio {
    private static final String TAG = "NativePianoAudio";
    private static final String PCM_DIR = "public/sounds/piano-native";

    private static final int SAMPLE_RATE = 48000;
    private static final int FRAMES_PER_BUFFER = 256;
    private static final int ATTACK_FRAMES = 96; // 2 ms
    private static final float MASTER_GAIN = 0.60f;
    private static final float LIMITER_THRESHOLD = 0.92f;
    private static final float SOFT_CLIP_THRESHOLD = 0.97f;
    private static final float LIMITER_ATTACK_SEC = 0.0008f; // 0.8 ms
    private static final float LIMITER_RELEASE_SEC = 0.12f; // 120 ms
    private static final float DC_BLOCK_R = 0.9985f;
    private static final long CANCEL_FRAMES = 384; // 8 ms smooth stop
    /** 已经落后混音写入头超过 250 ms 的事件直接丢弃，避免补发成一串迟到音。 */
    private static final long LATE_DROP_FRAMES = SAMPLE_RATE / 4;
    private static final double MAX_SCHEDULE_SEC = 24.0 * 60.0 * 60.0;

    /** 延音踏板会把多个小节的长音叠加起来；给快速/踏瓣段落留足够的余量，避免丢音。 */
    private static final int MAX_VOICES = 96;
    private static final int MAX_EVENTS = 1024;

    private static final int KIND_NOTE = 0;
    private static final int KIND_CLICK = 1;

    private static final int LAYER_PP = 0;
    private static final int LAYER_MP = 1;
    private static final int LAYER_MF = 2;
    private static final int LAYER_FF = 3;
    private static final String[] LAYER_FILE_PREFIXES = {"P", "M", "F", "L"};
    /**
     * 原始 Web Splendid Grand 采样集（public/samples/splendid-grand 的本地 OGG）转码。
     * 力度层与 smplr 的 LAYERS 映射一致：PP(41-67) / MP(68-84) / MF(85-100) / FF(101-127)；
     * PPP(1-40) 与 PP 使用同一采样。每 6 半音取一个目标音（15 个，覆盖 MIDI 24-108），
     * 每个目标音选择该层最近的原始采样根音，文件名与锚点均按原始根音的实际音高命名，
     * 完整保留原始采样时长与动态。
     */
    private static final int[] ANCHORS_STANDARD = {23, 29, 35, 41, 48, 53, 60, 65, 72, 77, 83, 90, 96, 102, 108};
    private static final int[] ANCHORS_FF = {23, 29, 35, 41, 48, 53, 60, 65, 72, 77, 83, 89, 96, 102, 108};
    private static final int[][] ANCHORS = {
            ANCHORS_STANDARD, ANCHORS_STANDARD, ANCHORS_STANDARD, ANCHORS_FF
    };
    private static final String[] NOTE_NAMES = {
            "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"
    };

    private static volatile NativePianoAudio instance;

    private final AssetManager assets;
    private final CompletableFuture<Void> loadFuture = new CompletableFuture<>();
    private final Thread audioThread;

    private final ConcurrentHashMap<Long, PcmSample> samples = new ConcurrentHashMap<>();

    // 原始类型事件队列：只在 eventLock 下由 JS 桥线程写入，由音频线程按 256 帧窗口消费。
    // 使用固定数组避免每个音符/节拍器事件在音频线程中产生对象与 GC 压力。
    private final Object eventLock = new Object();
    /** 以混音写入帧编号为单位的绝对触发时刻，对齐到同一个 48 kHz 时钟。 */
    private final long[] eventDueFrame = new long[MAX_EVENTS];
    private final int[] eventKind = new int[MAX_EVENTS];
    private final int[] eventMidi = new int[MAX_EVENTS];
    private final int[] eventVelocity = new int[MAX_EVENTS];
    private final double[] eventDuration = new double[MAX_EVENTS];
    private final boolean[] eventAccent = new boolean[MAX_EVENTS];
    private final float[] eventVolume = new float[MAX_EVENTS];
    private final long[] eventEpoch = new long[MAX_EVENTS];
    private int eventCount = 0;

    private final AtomicLong noteEpoch = new AtomicLong();
    private final AtomicLong clickEpoch = new AtomicLong();

    private volatile boolean ready = false;
    private volatile String error = "";
    private short[] accentClick;
    private short[] normalClick;
    private AudioTrack track;

    private static final class PcmSample {
        final short[] pcm;

        PcmSample(short[] pcm) {
            this.pcm = pcm;
        }
    }

    /** 可复用的 Voice 对象（音频线程独占，预分配以避免渲染路径中的分配）。 */
    private static final class Voice {
        short[] pcm;
        double rate;
        float gain;
        long startFrame;
        long holdFrames;
        long releaseFrames;
        int attackFrames;
        boolean click;
        long epoch;
        double pos;
        boolean dead;
        boolean canceling;
        long cancelStartFrame;

        void activate(short[] pcm, double rate, float gain, long startFrame, long holdFrames,
                      long releaseFrames, int attackFrames, boolean click, long epoch) {
            this.pcm = pcm;
            this.rate = rate;
            this.gain = gain;
            this.startFrame = startFrame;
            this.holdFrames = holdFrames;
            this.releaseFrames = releaseFrames;
            this.attackFrames = attackFrames;
            this.click = click;
            this.epoch = epoch;
            this.pos = 0.0;
            this.dead = false;
            this.canceling = false;
            this.cancelStartFrame = 0;
        }
    }

    private NativePianoAudio(Context context) {
        this.assets = context.getAssets();
        this.audioThread = new Thread(this::loadAndStart, "native-piano-audio");
        this.audioThread.setDaemon(true);
        this.audioThread.start();
    }

    public static synchronized NativePianoAudio getInstance(Context context) {
        if (instance == null) {
            instance = new NativePianoAudio(context.getApplicationContext());
        }
        return instance;
    }

    /** 进程启动时由 MainActivity 调用：立即返回，后台音频线程完成 PCM 读取与 AudioTrack 启动。 */
    public static void warmUp(Context context) {
        try {
            getInstance(context);
        } catch (Throwable t) {
            Log.e(TAG, "Unable to create native piano audio", t);
        }
    }

    private void loadAndStart() {
        try {
            for (int layer = 0; layer < LAYER_FILE_PREFIXES.length; layer++) {
                for (int anchor : ANCHORS[layer]) {
                    String path = PCM_DIR + "/" + LAYER_FILE_PREFIXES[layer] + "_"
                            + noteName(anchor) + ".wav";
                    short[] pcm = readPcmWav(path);
                    if (pcm.length < 2) throw new IOException("Empty PCM sample: " + path);
                    samples.put(key(layer, anchor), new PcmSample(pcm));
                }
            }
            accentClick = makeClick(1200.0, true);
            normalClick = makeClick(800.0, false);
            createAudioTrack();
            Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO);
            ready = true;
            loadFuture.complete(null);
            Log.i(TAG, "native audio ready (AudioTrack PCM mixer): " + samples.size()
                    + " anchors, " + FRAMES_PER_BUFFER + " frames/buffer, "
                    + MAX_VOICES + " voice pool");
            runMixer();
        } catch (Throwable t) {
            error = t.getClass().getSimpleName() + ": " + t.getMessage();
            loadFuture.completeExceptionally(t);
            Log.e(TAG, "native audio load failed: " + error, t);
            releaseTrack();
        }
    }

    private static long key(int layer, int anchorMidi) {
        return ((long) layer << 32) | (anchorMidi & 0xffffffffL);
    }

    private static String noteName(int midi) {
        int octave = midi / 12 - 1;
        return NOTE_NAMES[midi % 12] + octave;
    }

    private static int le16(byte[] b, int offset) {
        return (b[offset] & 0xff) | ((b[offset + 1] & 0xff) << 8);
    }

    private static int le32(byte[] b, int offset) {
        return (b[offset] & 0xff) | ((b[offset + 1] & 0xff) << 8)
                | ((b[offset + 2] & 0xff) << 16) | ((b[offset + 3] & 0xff) << 24);
    }

    /** 读取 48 kHz / 单声道 / 16-bit PCM WAV（由构建资源预解码生成）。 */
    private short[] readPcmWav(String path) throws IOException {
        byte[] bytes;
        try (InputStream in = assets.open(path);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[1 << 16];
            int n;
            while ((n = in.read(buffer)) > 0) out.write(buffer, 0, n);
            bytes = out.toByteArray();
        }
        if (bytes.length < 44
                || bytes[0] != 'R' || bytes[1] != 'I' || bytes[2] != 'F' || bytes[3] != 'F'
                || bytes[8] != 'W' || bytes[9] != 'A' || bytes[10] != 'V' || bytes[11] != 'E') {
            throw new IOException("Not a RIFF/WAVE file: " + path);
        }
        int pos = 12;
        int dataOffset = -1;
        int dataSize = 0;
        int channels = 0;
        int rate = 0;
        int bits = 0;
        while (pos + 8 <= bytes.length) {
            String id = new String(bytes, pos, 4, StandardCharsets.US_ASCII);
            int size = le32(bytes, pos + 4);
            int body = pos + 8;
            if (id.equals("fmt ")) {
                int format = le16(bytes, body);
                channels = le16(bytes, body + 2);
                rate = le32(bytes, body + 4);
                bits = le16(bytes, body + 14);
                if (format != 1) throw new IOException("Unsupported WAV codec in " + path);
            } else if (id.equals("data")) {
                dataOffset = body;
                dataSize = Math.min(size, bytes.length - body);
                break;
            }
            pos = body + size + (size & 1);
        }
        if (dataOffset < 0 || channels != 1 || rate != SAMPLE_RATE || bits != 16) {
            throw new IOException("Expected mono 48000 Hz 16-bit PCM: " + path
                    + " (ch=" + channels + ", rate=" + rate + ", bits=" + bits + ")");
        }
        int count = dataSize / 2;
        short[] pcm = new short[count];
        for (int i = 0; i < count; i++) {
            int lo = bytes[dataOffset + i * 2] & 0xff;
            int hi = bytes[dataOffset + i * 2 + 1];
            pcm[i] = (short) ((hi << 8) | lo);
        }
        return pcm;
    }

    private short[] makeClick(double frequency, boolean accent) {
        int count = Math.round(SAMPLE_RATE * 0.05f);
        short[] pcm = new short[count];
        for (int i = 0; i < count; i++) {
            double t = i / (double) SAMPLE_RATE;
            double attack = Math.min(1.0, t / 0.003);
            double env = attack * Math.exp(-t / 0.014);
            double phase = (t * frequency) % 1.0;
            double wave = accent
                    ? (phase < 0.5 ? 4.0 * phase - 1.0 : 3.0 - 4.0 * phase)
                    : Math.sin(2.0 * Math.PI * phase);
            pcm[i] = (short) Math.round(wave * env * 0.92 * 32767.0);
        }
        return pcm;
    }

    private void createAudioTrack() throws IOException {
        int minBufferBytes = AudioTrack.getMinBufferSize(
                SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (minBufferBytes <= 0) {
            throw new IOException("AudioTrack min buffer unavailable: " + minBufferBytes);
        }
        int desiredBytes = Math.max(minBufferBytes, FRAMES_PER_BUFFER * 2 * 4);
        AudioFormat format = new AudioFormat.Builder()
                .setSampleRate(SAMPLE_RATE)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build();
        AudioAttributes attributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build();
        AudioTrack.Builder builder = new AudioTrack.Builder()
                .setAudioAttributes(attributes)
                .setAudioFormat(format)
                .setBufferSizeInBytes(desiredBytes)
                .setTransferMode(AudioTrack.MODE_STREAM);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY);
        }
        AudioTrack created = builder.build();
        if (created.getState() != AudioTrack.STATE_INITIALIZED) {
            created.release();
            throw new IOException("AudioTrack not initialized");
        }
        try {
            created.play();
        } catch (Throwable t) {
            created.release();
            throw new IOException("AudioTrack.play failed", t);
        }
        if (created.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
            created.release();
            throw new IOException("AudioTrack did not enter PLAYING state");
        }
        track = created;
        Log.i(TAG, "AudioTrack ready: sampleRate=" + SAMPLE_RATE + ", bufferBytes=" + desiredBytes
                + ", minBufferBytes=" + minBufferBytes);
    }

    private static int clamp(int value, int min, int max) {
        return Math.max(min, Math.min(max, value));
    }

    private static float softClip(float x) {
        float ax = Math.abs(x);
        if (ax <= SOFT_CLIP_THRESHOLD) return x;
        float over = (ax - SOFT_CLIP_THRESHOLD) / (1.0f - SOFT_CLIP_THRESHOLD);
        float limited = SOFT_CLIP_THRESHOLD
                + (1.0f - SOFT_CLIP_THRESHOLD) * (float) Math.tanh(over);
        return x < 0 ? -limited : limited;
    }

    private int selectLayer(int midi, int velocity) {
        // 与 Web 端 smplr 的 Splendid Grand 力度层区间保持一致。
        if (velocity >= 101) return LAYER_FF;
        if (velocity >= 85) return LAYER_MF;
        if (velocity >= 68) return LAYER_MP;
        return LAYER_PP;
    }

    private static int nearestAnchor(int[] anchors, int midi) {
        int best = anchors[0];
        int bestDistance = Math.abs(best - midi);
        for (int anchor : anchors) {
            int distance = Math.abs(anchor - midi);
            if (distance < bestDistance) {
                best = anchor;
                bestDistance = distance;
            }
        }
        return best;
    }

    public CompletableFuture<Void> prepareAsync() {
        return loadFuture;
    }

    public String getError() {
        return error;
    }

    public int getLoadedPianoIds() {
        return samples.size();
    }

    public int getClickCount() {
        return (accentClick != null ? 1 : 0) + (normalClick != null ? 1 : 0);
    }

    public int getSampleRate() {
        return SAMPLE_RATE;
    }

    /**
     * 当前已经播放到 AudioTrack 播放头的音频时钟（秒）。混音线程会提前写入
     * 约 80 ms 数据，因此必须用播放头而不是 System.nanoTime() 来做可视时钟。
     */
    public double getPlaybackTimeSec() {
        AudioTrack current = track;
        if (current == null) return 0.0;
        return (current.getPlaybackHeadPosition() & 0xffffffffL) / (double) SAMPLE_RATE;
    }

    /**
     * 调度一个钢琴音；atTimeSec 是与 getPlaybackTimeSec() 同一 48 kHz 播放头
     * 时钟上的绝对时间，midi 为 21..108，velocity 1..127。
     */
    public void playNote(int midi, double atTimeSec, double durationMs, int velocity) {
        if (!ready || !Double.isFinite(atTimeSec)) return;
        long dueFrame = Math.round(Math.max(0.0, Math.min(MAX_SCHEDULE_SEC, atTimeSec)) * SAMPLE_RATE);
        synchronized (eventLock) {
            addEventLocked(
                    dueFrame,
                    KIND_NOTE, midi, velocity, Math.max(0.05, durationMs / 1000.0),
                    false, 0f, noteEpoch.get());
        }
    }

    /** 调度一次节拍器提示音；atTimeSec 是同一个 48 kHz 播放头时钟的绝对时间。 */
    public void scheduleClick(double atTimeSec, boolean accent, float volume) {
        if (!ready || !Double.isFinite(atTimeSec)) return;
        long dueFrame = Math.round(Math.max(0.0, Math.min(MAX_SCHEDULE_SEC, atTimeSec)) * SAMPLE_RATE);
        synchronized (eventLock) {
            addEventLocked(
                    dueFrame,
                    KIND_CLICK, 0, 0, 0.0, accent, volume, clickEpoch.get());
        }
    }

    private void addEventLocked(long dueFrame, int kind, int midi, int velocity,
                                double durationSec, boolean accent, float volume, long epoch) {
        if (eventCount >= MAX_EVENTS) return;
        int i = eventCount++;
        eventDueFrame[i] = dueFrame;
        eventKind[i] = kind;
        eventMidi[i] = midi;
        eventVelocity[i] = velocity;
        eventDuration[i] = durationSec;
        eventAccent[i] = accent;
        eventVolume[i] = volume;
        eventEpoch[i] = epoch;
    }

    private void copyEventLocked(int from, int to) {
        eventDueFrame[to] = eventDueFrame[from];
        eventKind[to] = eventKind[from];
        eventMidi[to] = eventMidi[from];
        eventVelocity[to] = eventVelocity[from];
        eventDuration[to] = eventDuration[from];
        eventAccent[to] = eventAccent[from];
        eventVolume[to] = eventVolume[from];
        eventEpoch[to] = eventEpoch[from];
    }

    private void removeEventsOfKindLocked(int kind) {
        int write = 0;
        for (int read = 0; read < eventCount; read++) {
            if (eventKind[read] == kind) continue;
            if (write != read) copyEventLocked(read, write);
            write++;
        }
        eventCount = write;
    }

    /** 平滑停止已调度 / 正在发声的钢琴音（8 ms 快速淡出，不影响节拍器）。 */
    public void stopAllNotes() {
        synchronized (eventLock) {
            noteEpoch.incrementAndGet();
            removeEventsOfKindLocked(KIND_NOTE);
        }
    }

    /** 取消尚未开始的节拍器点击，已开始的短点击可自然播放完。 */
    public void cancelPendingClicks() {
        synchronized (eventLock) {
            removeEventsOfKindLocked(KIND_CLICK);
        }
    }

    /** 平滑停止全部节拍器点击（包括正在播放的）并取消未开始的。 */
    public void stopAllClicks() {
        synchronized (eventLock) {
            clickEpoch.incrementAndGet();
            removeEventsOfKindLocked(KIND_CLICK);
        }
    }

    private boolean activateVoice(Voice voice, int kind, int midi, int velocity,
                                  double durationSec, boolean accent, float volume,
                                  long startFrame, long epoch) {
        if (kind == KIND_CLICK) {
            short[] pcm = accent ? accentClick : normalClick;
            if (pcm == null) return false;
            float gain = Math.max(0f, Math.min(1f, volume)) * (accent ? 0.55f : 0.30f);
            voice.activate(pcm, 1.0, gain, startFrame, 0, 0, 0, true, epoch);
            return true;
        }

        int safeMidi = clamp(midi, 21, 108);
        int safeVelocity = clamp(velocity, 1, 127);
        int layer = selectLayer(safeMidi, safeVelocity);
        int anchor = nearestAnchor(ANCHORS[layer], safeMidi);
        PcmSample sample = samples.get(key(layer, anchor));
        if (sample == null) return false;
        double rate = Math.pow(2.0, (safeMidi - anchor) / 12.0);
        if (rate < 0.5 || rate > 2.0) return false;
        float gain = (float) Math.pow(safeVelocity / 127.0, 1.1);
        long holdFrames = Math.max((long) (0.06 * SAMPLE_RATE),
                Math.round(Math.max(0.0, durationSec) * SAMPLE_RATE));
        double noteDurationSec = holdFrames / (double) SAMPLE_RATE;
        // 自然的释音衰减，避免硬切产生的爆音。
        double releaseSec = Math.max(0.10, Math.min(0.35, noteDurationSec * 0.45));
        long releaseFrames = Math.round(releaseSec * SAMPLE_RATE);
        voice.activate(sample.pcm, rate, gain, startFrame, holdFrames, releaseFrames,
                ATTACK_FRAMES, false, epoch);
        return true;
    }

    private void runMixer() {
        final float[] mix = new float[FRAMES_PER_BUFFER];
        final short[] out = new short[FRAMES_PER_BUFFER];
        final Voice[] voices = new Voice[MAX_VOICES];
        for (int i = 0; i < MAX_VOICES; i++) voices[i] = new Voice();
        int activeVoices = 0;

        final float attackCoef = 1.0f - (float) Math.exp(
                -1.0 / (LIMITER_ATTACK_SEC * SAMPLE_RATE));
        final float releaseCoef = 1.0f - (float) Math.exp(
                -1.0 / (LIMITER_RELEASE_SEC * SAMPLE_RATE));
        float dcPrevIn = 0f;
        float dcPrevOut = 0f;
        float busGain = 1f;

        long frame = 0;
        boolean loggedFirstNote = false;
        boolean loggedFirstClick = false;

        while (true) {
            long bufferStartFrame = frame;
            long bufferEndFrame = frame + FRAMES_PER_BUFFER;

            synchronized (eventLock) {
                int i = 0;
                while (i < eventCount) {
                    if (eventDueFrame[i] > bufferEndFrame) {
                        i++;
                        continue;
                    }
                    // 取出并交换删除（事件数量很少，扫描/交换均为原始数组操作，无对象分配）。
                    final long dueFrame = eventDueFrame[i];
                    final int kind = eventKind[i];
                    final int midi = eventMidi[i];
                    final int velocity = eventVelocity[i];
                    final double durationSec = eventDuration[i];
                    final boolean accent = eventAccent[i];
                    final float volume = eventVolume[i];
                    final long epoch = eventEpoch[i];
                    eventCount--;
                    if (i != eventCount) copyEventLocked(eventCount, i);

                    if (dueFrame < bufferStartFrame - LATE_DROP_FRAMES) continue;
                    long currentEpoch = kind == KIND_NOTE ? noteEpoch.get() : clickEpoch.get();
                    if (epoch != currentEpoch) continue;
                    long offset = dueFrame <= bufferStartFrame
                            ? 0
                            : dueFrame - bufferStartFrame;
                    if (offset >= FRAMES_PER_BUFFER) offset = FRAMES_PER_BUFFER - 1;
                    if (activeVoices >= MAX_VOICES) continue;
                    Voice voice = voices[activeVoices];
                    if (activateVoice(voice, kind, midi, velocity, durationSec, accent, volume,
                        frame + offset, epoch)) {
                        activeVoices++;
                        if (kind == KIND_NOTE && !loggedFirstNote) {
                            loggedFirstNote = true;
                            Log.i(TAG, "first PCM-mixed piano note started midi=" + midi
                                    + " dueInMs=" + Math.max(0, Math.round(
                                    (dueFrame / (double) SAMPLE_RATE - getPlaybackTimeSec()) * 1000.0)));
                        } else if (kind == KIND_CLICK && !loggedFirstClick) {
                            loggedFirstClick = true;
                            Log.i(TAG, "first PCM-mixed metronome click started accent=" + accent);
                        }
                    }
                }
            }

            long currentNoteEpoch = noteEpoch.get();
            long currentClickEpoch = clickEpoch.get();
            for (int i = 0; i < activeVoices; i++) {
                Voice voice = voices[i];
                long currentEpoch = voice.click ? currentClickEpoch : currentNoteEpoch;
                if (voice.epoch != currentEpoch && !voice.canceling) {
                    if (voice.startFrame >= frame) {
                        voice.dead = true;
                    } else {
                        voice.canceling = true;
                        voice.cancelStartFrame = frame;
                    }
                }
            }

            Arrays.fill(mix, 0f);
            for (int i = 0; i < activeVoices; i++) {
                mixVoice(voices[i], mix, frame, FRAMES_PER_BUFFER);
            }

            // 回收结束的 Voice；数组内交换复用，避免 ArrayList 分配与迭代器开销。
            int write = 0;
            for (int i = 0; i < activeVoices; i++) {
                if (voices[i].dead) continue;
                if (write != i) {
                    Voice tmp = voices[write];
                    voices[write] = voices[i];
                    voices[i] = tmp;
                }
                write++;
            }
            activeVoices = write;

            // ---- 输出总线：主增益 → DC 阻断 → 峰值包络限幅 → 最终软限幅 ----
            float peak = 0f;
            for (int i = 0; i < FRAMES_PER_BUFFER; i++) {
                float x = mix[i] * MASTER_GAIN;
                float y = x - dcPrevIn + DC_BLOCK_R * dcPrevOut;
                dcPrevIn = x;
                dcPrevOut = y;
                mix[i] = y;
                float a = Math.abs(y);
                if (a > peak) peak = a;
            }
            float targetGain = peak > LIMITER_THRESHOLD ? LIMITER_THRESHOLD / peak : 1f;
            for (int i = 0; i < FRAMES_PER_BUFFER; i++) {
                float coef = targetGain < busGain ? attackCoef : releaseCoef;
                busGain += (targetGain - busGain) * coef;
                float value = softClip(mix[i] * busGain);
                int sample = Math.round(value * 32767f);
                out[i] = (short) clamp(sample, -32768, 32767);
            }

            // WRITE_BLOCKING 在缓冲紧张时可能只写入一部分帧，必须把余下的帧继续
            // 写完再推进 frame；否则会把半块静音算进音频时间轴，高速谱面就会断层。
            int offset = 0;
            while (offset < FRAMES_PER_BUFFER) {
                int written = track.write(out, offset, FRAMES_PER_BUFFER - offset,
                        AudioTrack.WRITE_BLOCKING);
                if (written < 0) {
                    Log.w(TAG, "AudioTrack.write error: " + written);
                    try {
                        Thread.sleep(5);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        return;
                    }
                    break;
                }
                if (written == 0) {
                    Thread.yield();
                    continue;
                }
                offset += written;
            }
            frame += FRAMES_PER_BUFFER;
        }
    }

    private void mixVoice(Voice voice, float[] mix, long bufferStartFrame, int frames) {
        if (voice.dead) return;
        if (voice.startFrame >= bufferStartFrame + frames) return;
        int start = (int) Math.max(0, voice.startFrame - bufferStartFrame);
        int length = voice.pcm.length;
        double pos = voice.pos;
        float gain = voice.gain;
        for (int j = start; j < frames; j++) {
            long elapsed = (bufferStartFrame + j) - voice.startFrame;
            float cancelEnv = 1f;
            if (voice.canceling) {
                long cancelElapsed = (bufferStartFrame + j) - voice.cancelStartFrame;
                if (cancelElapsed < 0) cancelElapsed = 0;
                if (cancelElapsed >= CANCEL_FRAMES) {
                    voice.dead = true;
                    break;
                }
                float p = cancelElapsed / (float) CANCEL_FRAMES;
                cancelEnv = 0.5f * (1.0f + (float) Math.cos(Math.PI * p));
            }
            if (!voice.click && elapsed >= voice.holdFrames + voice.releaseFrames) {
                voice.dead = true;
                break;
            }
            int idx = (int) pos;
            if (idx + 1 >= length) {
                voice.dead = true;
                break;
            }
            float fraction = (float) (pos - idx);
            float sample = (voice.pcm[idx] * (1.0f - fraction) + voice.pcm[idx + 1] * fraction)
                    / 32768.0f;
            float envelope = gain * cancelEnv;
            if (voice.attackFrames > 0 && elapsed < voice.attackFrames) {
                envelope *= (elapsed + 1) / (float) voice.attackFrames;
            }
            if (!voice.click && elapsed > voice.holdFrames) {
                float progress = (elapsed - voice.holdFrames) / (float) voice.releaseFrames;
                if (progress > 1.0f) progress = 1.0f;
                envelope *= 0.5f * (1.0f + (float) Math.cos(Math.PI * progress));
            }
            mix[j] += sample * envelope;
            pos += voice.rate;
        }
        voice.pos = pos;
    }

    private void releaseTrack() {
        AudioTrack current = track;
        track = null;
        if (current != null) {
            try {
                current.stop();
            } catch (Throwable ignored) {
            }
            try {
                current.release();
            } catch (Throwable ignored) {
            }
        }
    }
}
