package com.wireup.android;

import android.content.Context;
import android.os.SystemClock;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.view.inputmethod.InputConnectionWrapper;
import android.webkit.WebView;

/**
 * A WebView that can send terminal keys (Esc, Tab, arrows, Ctrl/Alt chords)
 * into the app's xterm terminals, like Termux's extra-keys row. Soft
 * keyboards type text rather than key events, so when Ctrl or Alt is armed
 * the next typed character is turned into a real key chord.
 */
public class TerminalWebView extends WebView {
    public interface ModifierListener { void onModifiersChanged(boolean ctrl, boolean alt); }

    private boolean ctrlArmed;
    private boolean altArmed;
    private ModifierListener listener;

    public TerminalWebView(Context context) {
        super(context);
    }

    public void setModifierListener(ModifierListener listener) { this.listener = listener; }

    public boolean isCtrlArmed() { return ctrlArmed; }
    public boolean isAltArmed() { return altArmed; }

    public void toggleCtrl() { ctrlArmed = !ctrlArmed; notifyModifiers(); }
    public void toggleAlt() { altArmed = !altArmed; notifyModifiers(); }

    private void notifyModifiers() {
        if (listener != null) listener.onModifiersChanged(ctrlArmed, altArmed);
    }

    private int consumeMeta() {
        int meta = 0;
        if (ctrlArmed) meta |= KeyEvent.META_CTRL_ON | KeyEvent.META_CTRL_LEFT_ON;
        if (altArmed) meta |= KeyEvent.META_ALT_ON | KeyEvent.META_ALT_LEFT_ON;
        if (ctrlArmed || altArmed) {
            ctrlArmed = false;
            altArmed = false;
            notifyModifiers();
        }
        return meta;
    }

    /** Send one key (with any armed modifiers) to the focused element. */
    public void sendKey(int keyCode) {
        sendKey(keyCode, consumeMeta());
    }

    private void sendKey(int keyCode, int meta) {
        long now = SystemClock.uptimeMillis();
        dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0, meta));
        dispatchKeyEvent(new KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0, meta));
    }

    /** Type literal text, or a chord when Ctrl/Alt is armed. */
    public void sendText(String text) {
        if ((ctrlArmed || altArmed) && text.length() == 1 && sendChord(text.charAt(0))) return;
        evaluateJavascript("document.execCommand('insertText', false, " + org.json.JSONObject.quote(text) + ")", null);
    }

    private boolean sendChord(char c) {
        KeyCharacterMap map = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD);
        KeyEvent[] events = map.getEvents(new char[]{Character.toLowerCase(c)});
        if (events == null) return false;
        int meta = consumeMeta();
        for (KeyEvent e : events) {
            if (e.getKeyCode() == KeyEvent.KEYCODE_SHIFT_LEFT || e.getKeyCode() == KeyEvent.KEYCODE_SHIFT_RIGHT) continue;
            if (e.getAction() == KeyEvent.ACTION_DOWN) sendKey(e.getKeyCode(), meta | (e.getMetaState() & KeyEvent.META_SHIFT_MASK));
        }
        return true;
    }

    @Override
    public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
        InputConnection base = super.onCreateInputConnection(outAttrs);
        if (base == null) return null;
        return new InputConnectionWrapper(base, true) {
            @Override
            public boolean commitText(CharSequence text, int newCursorPosition) {
                if ((ctrlArmed || altArmed) && text != null && text.length() == 1 && sendChord(text.charAt(0))) return true;
                return super.commitText(text, newCursorPosition);
            }

            @Override
            public boolean setComposingText(CharSequence text, int newCursorPosition) {
                if ((ctrlArmed || altArmed) && text != null && text.length() == 1) {
                    super.finishComposingText();
                    if (sendChord(text.charAt(0))) return true;
                }
                return super.setComposingText(text, newCursorPosition);
            }
        };
    }
}
