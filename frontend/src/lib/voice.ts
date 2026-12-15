/** Read-aloud and dictation helpers built on the Web Speech API. */

export const AGENT_SEND_EVENT = 'wireup-agent-send'
export type AgentSendDetail = { projectId: string; text: string }

/** Ask the agent dock of the given project to send a prompt. */
export function askAgent(projectId: string, text: string) {
  window.dispatchEvent(new CustomEvent<AgentSendDetail>(AGENT_SEND_EVENT, { detail: { projectId, text } }))
}

export function speechSupported() {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined'
}

/** Strip Markdown and code so speech reads like prose. */
export function speakableText(markdown: string) {
  return markdown
    .replace(/```[\s\S]*?```/g, ' (code omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export function speak(text: string, onEnd?: () => void) {
  if (!speechSupported()) { onEnd?.(); return }
  window.speechSynthesis.cancel()
  const utterance = new SpeechSynthesisUtterance(speakableText(text).slice(0, 4000))
  utterance.rate = 1.05
  utterance.onend = () => onEnd?.()
  utterance.onerror = () => onEnd?.()
  window.speechSynthesis.speak(utterance)
}

export function stopSpeaking() {
  if (speechSupported()) window.speechSynthesis.cancel()
}

type RecognitionResultEvent = { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }
type Recognition = {
  lang: string; continuous: boolean; interimResults: boolean
  onresult: ((event: RecognitionResultEvent) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void; stop(): void; abort(): void
}
type RecognitionCtor = new () => Recognition

function recognitionCtor(): RecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const scope = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor }
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null
}

export function dictationSupported() {
  return recognitionCtor() !== null
}

/**
 * Start dictation. `onText` receives the full transcript so far (final + interim).
 * Returns a stop function. Errors (e.g. no speech service in this runtime) go to `onError`.
 */
export function startDictation(onText: (text: string, final: boolean) => void, onEnd: () => void, onError: (message: string) => void) {
  const Ctor = recognitionCtor()
  if (!Ctor) { onError('Dictation is not available in this app runtime.'); onEnd(); return () => {} }
  const recognition = new Ctor()
  recognition.lang = navigator.language || 'en-US'
  recognition.continuous = true
  recognition.interimResults = true
  let finalText = ''
  recognition.onresult = event => {
    let interim = ''
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i]
      if (result.isFinal) finalText += result[0].transcript
      else interim += result[0].transcript
    }
    onText((finalText + interim).trim(), !interim)
  }
  recognition.onerror = event => {
    const messages: Record<string, string> = {
      'not-allowed': 'Microphone permission was denied.',
      'service-not-allowed': 'Speech recognition is not available in this app runtime.',
      network: 'Speech recognition needs an internet connection.',
      'no-speech': 'No speech heard.',
      'audio-capture': 'No microphone found.',
    }
    if (event.error !== 'aborted') onError(messages[event.error] ?? `Dictation failed (${event.error}).`)
  }
  recognition.onend = onEnd
  try { recognition.start() } catch (error) { onError((error as Error).message); onEnd() }
  return () => { try { recognition.stop() } catch { /* already stopped */ } }
}
