package com.sunstrikes.autofingering;

import android.content.Context;
import android.content.pm.PackageManager;
import android.media.midi.MidiDevice;
import android.media.midi.MidiDeviceInfo;
import android.media.midi.MidiManager;
import android.media.midi.MidiOutputPort;
import android.media.midi.MidiReceiver;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Android 原生 USB / 蓝牙 MIDI 输入接口。
 *
 * 使用 Android 的 MidiManager（android.media.midi）直接读取电钢琴的 MIDI 输出端口，
 * 不依赖 WebView 的 Web MIDI API。native 线程收到 onSend 后立即通过 Capacitor
 * 事件桥发送原始字节与硬件时间戳，JS 侧拆包并复用现有 MIDI 解析与练习状态机。
 */
@CapacitorPlugin(name = "NativeMidi")
public class MidiInputPlugin extends Plugin {
    private static final String TAG = "NativeMidi";

    private MidiManager midiManager;
    private Handler mainHandler;
    private boolean supported = false;

    private final Object connectionLock = new Object();
    private final Map<Integer, DeviceConnection> connections = new HashMap<>();
    private int generation = 0;

    private final class DeviceConnection {
        final MidiDeviceInfo info;
        final MidiDevice device;
        final String id;
        final String name;
        final String manufacturer;
        final List<MidiOutputPort> ports = new ArrayList<>();

        DeviceConnection(MidiDeviceInfo info, MidiDevice device) {
            this.info = info;
            this.device = device;
            this.id = String.valueOf(info.getId());
            Bundle props = info.getProperties();
            String n = props != null ? props.getString(MidiDeviceInfo.PROPERTY_NAME) : null;
            String m = props != null ? props.getString(MidiDeviceInfo.PROPERTY_MANUFACTURER) : null;
            this.name = (n != null && !n.trim().isEmpty()) ? n.trim()
                    : ("MIDI 设备 " + info.getId());
            this.manufacturer = m == null ? "" : m.trim();
        }
    }

    private final MidiManager.DeviceCallback deviceCallback = new MidiManager.DeviceCallback() {
        @Override
        public void onDeviceAdded(MidiDeviceInfo device) {
            notifyDevicesChanged();
        }

        @Override
        public void onDeviceRemoved(MidiDeviceInfo device) {
            closeConnection(device.getId());
            notifyDevicesChanged();
        }
    };

    @Override
    public void load() {
        Context context = getContext();
        if (context == null) return;
        try {
            PackageManager pm = context.getPackageManager();
            supported = pm != null && pm.hasSystemFeature(PackageManager.FEATURE_MIDI);
            if (!supported) {
                Log.i(TAG, "Android MIDI feature not available on this device");
                return;
            }
            midiManager = (MidiManager) context.getSystemService(Context.MIDI_SERVICE);
            if (midiManager == null) {
                supported = false;
                return;
            }
            mainHandler = new Handler(Looper.getMainLooper());
            midiManager.registerDeviceCallback(deviceCallback, mainHandler);
            Log.i(TAG, "Native MIDI ready, devices=" + midiManager.getDevices().length);
        } catch (Throwable t) {
            supported = false;
            Log.w(TAG, "Unable to initialize native MIDI", t);
        }
    }

    @Override
    protected void handleOnDestroy() {
        try {
            if (midiManager != null) midiManager.unregisterDeviceCallback(deviceCallback);
        } catch (Throwable ignored) {
        }
        closeAllConnections();
        super.handleOnDestroy();
    }

    private boolean midiReady() {
        return supported && midiManager != null && mainHandler != null;
    }

    private List<MidiDeviceInfo> outputDevices() {
        List<MidiDeviceInfo> result = new ArrayList<>();
        if (!midiReady()) return result;
        try {
            MidiDeviceInfo[] devices = midiManager.getDevices();
            if (devices == null) return result;
            for (MidiDeviceInfo info : devices) {
                if (info != null && info.getOutputPortCount() > 0) result.add(info);
            }
        } catch (Throwable t) {
            Log.w(TAG, "Unable to list MIDI devices", t);
        }
        return result;
    }

    private JSArray devicesArray(List<MidiDeviceInfo> devices) {
        JSArray arr = new JSArray();
        for (MidiDeviceInfo info : devices) {
            JSObject item = new JSObject();
            Bundle props = info.getProperties();
            String name = props != null ? props.getString(MidiDeviceInfo.PROPERTY_NAME) : null;
            String manufacturer = props != null
                    ? props.getString(MidiDeviceInfo.PROPERTY_MANUFACTURER) : null;
            item.put("id", String.valueOf(info.getId()));
            item.put("name", (name != null && !name.trim().isEmpty()) ? name.trim()
                    : ("MIDI 设备 " + info.getId()));
            item.put("manufacturer", manufacturer == null ? "" : manufacturer.trim());
            item.put("state", "connected");
            arr.put(item);
        }
        return arr;
    }

    private JSObject snapshot() {
        JSObject res = new JSObject();
        res.put("supported", midiReady());
        res.put("devices", devicesArray(outputDevices()));
        res.put("nowNanos", System.nanoTime());
        return res;
    }

    @PluginMethod
    public void start(PluginCall call) {
        call.resolve(snapshot());
    }

    @PluginMethod
    public void listDevices(PluginCall call) {
        call.resolve(snapshot());
    }

    private void notifyDevicesChanged() {
        try {
            notifyListeners("devicesChanged", snapshot());
        } catch (Throwable t) {
            Log.w(TAG, "Unable to notify MIDI devices change", t);
        }
    }

    /**
     * 打开全部（或指定）带输出端口的 MIDI 设备。deviceId 为空 / "all" 表示合并全部设备。
     * 设备打开是异步的；打开成功后会继续 notifyDevicesChanged 以外无需额外事件，
     * 后续 MIDI 字节会通过 midiMessage 事件发送。
     */
    @PluginMethod
    public void connect(PluginCall call) {
        if (!midiReady()) {
            JSObject res = new JSObject();
            res.put("supported", false);
            res.put("devices", new JSArray());
            res.put("nowNanos", System.nanoTime());
            call.resolve(res);
            return;
        }
        final String requested = call.getString("deviceId");
        mainHandler.post(() -> {
            closeAllConnections();
            final int myGeneration = ++generation;
            List<MidiDeviceInfo> targets = outputDevices();
            for (MidiDeviceInfo info : targets) {
                boolean wantsThis = requested == null || requested.isEmpty()
                        || "all".equals(requested) || requested.equals(String.valueOf(info.getId()));
                if (!wantsThis) continue;
                try {
                    midiManager.openDevice(info, device -> {
                        if (device == null) {
                            notifyMidiError(String.valueOf(info.getId()), "无法打开 MIDI 设备");
                            return;
                        }
                        if (myGeneration != generation) {
                            try {
                                device.close();
                            } catch (Throwable ignored) {
                            }
                            return;
                        }
                        attachDevice(info, device);
                    }, mainHandler);
                } catch (Throwable t) {
                    Log.w(TAG, "openDevice failed for " + info.getId(), t);
                    notifyMidiError(String.valueOf(info.getId()), "无法打开 MIDI 设备");
                }
            }
            call.resolve(snapshot());
        });
    }

    private void attachDevice(MidiDeviceInfo info, MidiDevice device) {
        DeviceConnection connection = new DeviceConnection(info, device);
        int channelCount = info.getOutputPortCount();
        synchronized (connectionLock) {
            connections.put(info.getId(), connection);
        }
        for (int portIndex = 0; portIndex < channelCount; portIndex++) {
            try {
                MidiOutputPort port = device.openOutputPort(portIndex);
                if (port == null) continue;
                final int finalPortIndex = portIndex;
                MidiReceiver receiver = new MidiReceiver() {
                    @Override
                    public void onSend(byte[] msg, int offset, int count, long timestamp)
                            throws IOException {
                        deliverMessage(connection, finalPortIndex, msg, offset, count, timestamp);
                    }
                };
                port.connect(receiver);
                connection.ports.add(port);
            } catch (Throwable t) {
                Log.w(TAG, "Unable to open MIDI output port " + portIndex + " for " + info.getId(), t);
            }
        }
        Log.i(TAG, "Connected native MIDI device " + connection.name + " (ports=" + connection.ports.size() + ")");
    }

    private void deliverMessage(DeviceConnection connection, int portIndex, byte[] msg,
                                int offset, int count, long timestampNanos) {
        if (count <= 0 || msg == null) return;
        JSObject data = new JSObject();
        data.put("deviceId", connection.id);
        data.put("portId", connection.id + ":" + portIndex);
        data.put("name", connection.name);
        data.put("manufacturer", connection.manufacturer);
        JSArray bytes = new JSArray();
        int end = Math.min(msg.length, offset + count);
        for (int i = Math.max(0, offset); i < end; i++) {
            bytes.put((int) (msg[i] & 0xff));
        }
        data.put("data", bytes);
        data.put("timestampNanos", timestampNanos);
        data.put("receivedNanos", System.nanoTime());
        notifyListeners("midiMessage", data);
    }

    private void notifyMidiError(String deviceId, String message) {
        JSObject err = new JSObject();
        err.put("deviceId", deviceId);
        err.put("message", message);
        notifyListeners("midiError", err);
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        if (mainHandler != null) {
            mainHandler.post(() -> {
                generation++;
                closeAllConnections();
                call.resolve(snapshot());
            });
        } else {
            call.resolve(snapshot());
        }
    }

    private void closeConnection(int deviceId) {
        DeviceConnection conn;
        synchronized (connectionLock) {
            conn = connections.remove(deviceId);
        }
        closeConnection(conn);
    }

    private void closeConnection(DeviceConnection conn) {
        if (conn == null) return;
        for (MidiOutputPort port : conn.ports) {
            try {
                port.close();
            } catch (Throwable ignored) {
            }
        }
        conn.ports.clear();
        try {
            conn.device.close();
        } catch (Throwable ignored) {
        }
    }

    private void closeAllConnections() {
        Map<Integer, DeviceConnection> copy;
        synchronized (connectionLock) {
            copy = new HashMap<>(connections);
            connections.clear();
        }
        for (DeviceConnection conn : copy.values()) closeConnection(conn);
    }
}
