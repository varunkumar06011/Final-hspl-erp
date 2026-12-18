import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Drawer,
  IconButton,
  Link,
  MenuItem,
  Paper,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import {
  AttachFile as AttachIcon,
  AutoAwesome as AssistantIcon,
  Build as ServiceIcon,
  AddCircleOutline as AddIcon,
  Close as CloseIcon,
  DeleteOutline as RemoveIcon,
  Description as DocumentIcon,
  EditOutlined as EditIcon,
  Inventory2 as MaterialIcon,
  LocalShipping as ReceiptIcon,
  PersonAdd as VendorIcon,
  PhotoCamera as CameraIcon,
  PointOfSale as SiteBillIcon,
  Receipt as InvoiceIcon,
  ReceiptLong as POIcon,
  RequestQuote as QuotationIcon,
  Warehouse as StockIcon,
  PictureAsPdf as PdfIcon,
  Mic as MicIcon,
  MicOff as MicOffIcon,
  History as ActivityIcon,
  RecordVoiceOver as VoiceModeIcon,
  StopCircleOutlined as StopSpeakIcon,
  VolumeUp as SpeakIcon,
  OpenInNew as OpenIcon,
  RestartAlt as NewChatIcon,
  Send as SendIcon,
} from '@mui/icons-material';
import { useTranslation } from 'react-i18next';
import api from '../config/api';
import CameraCapture from './CameraCapture';
import MikoActivityDialog from './MikoActivityDialog';
import ProgressUploadDialog from './ProgressUploadDialog';
import type { StagesData } from '../utils/progressStages';
import { useAuthStore } from '../stores/authStore';
import { moduleSwitchedOff } from '../utils/moduleAccess';
import { Permission, hasPermission } from '@hospital-erp/shared';
import { enumLabel, formatCurrency, formatDate } from '../utils/enumOptions';

interface GeminiContent {
  role: 'user' | 'model';
  parts: Record<string, unknown>[];
}
interface SummaryItem {
  name: string;
  qty?: string;
  unit?: string;
  rate?: string;
  amount?: string;
}
interface ActionSummary {
  fields: { key: string; value: string }[];
  items?: SummaryItem[];
  totals?: { key: string; value: string }[];
}
/** One input of a card's Edit form. */
interface EditField {
  key: string;
  kind: 'text' | 'number' | 'date' | 'select';
  options?: string[];
  value: string;
}
interface EditState {
  fields: EditField[];
  items?: { columns: Omit<EditField, 'value'>[]; rows: Record<string, string>[] };
}
interface PendingAction {
  id: string;
  tool: string;
  /** create = adds a record; action = approve / reject / pay... an existing one. */
  verb?: 'create' | 'action';
  /** Confirm needs the user's login PIN. */
  needsPin?: boolean;
  summary: ActionSummary;
  edit: EditState | null;
  /** site_bill_over_limit: a site bill above the limit, offered as a material request instead. */
  note?: string;
}
/** A fixed server message shown in the user's language (`notice.<key>`). */
interface ChatNotice {
  key: string;
  values: Record<string, string>;
}
/** The open Edit form of one card. `src` is the index of the line in the saved proposal (null = new line). */
interface Editor {
  fields: Record<string, string>;
  rows: { src: number | null; values: Record<string, string> }[];
  saving: boolean;
  error?: string;
}
interface ListTable {
  entity: string;
  columns: string[];
  total: number;
  rows: { id: string; link: string | null; values: Record<string, unknown> }[];
}
/** A question from Miko with tap-able answers. */
interface AskPrompt {
  question: string;
  options: string[];
  askPhoto: boolean;
}
/** What Miko's reader made of a photo / PDF. */
interface DocumentNote {
  id: string;
  documentType: string;
  lines: number;
  vendor: string | null;
  total: number | null;
  unclear: boolean;
}
/** A create flow on Miko's start menu (GET /assistant/flows). */
interface FlowOption {
  id: string;
  tool: string;
  photo: 'required' | 'optional';
}
type Msg =
  | { id: number; role: 'user'; text: string; images?: string[] }
  | {
      id: number;
      role: 'assistant';
      text: string;
      tables: ListTable[];
      pending: PendingAction[];
      ask: AskPrompt | null;
      document: DocumentNote | null;
      notice?: ChatNotice | null;
    }
  | { id: number; role: 'menu' }
  | { id: number; role: 'error'; text: string };

const FLOW_ICONS: Record<string, typeof MaterialIcon> = {
  material_request: MaterialIcon,
  service_request: ServiceIcon,
  quotation: QuotationIcon,
  purchase_order: POIcon,
  goods_receipt: ReceiptIcon,
  invoice: InvoiceIcon,
  stock_entry: StockIcon,
  site_bill: SiteBillIcon,
  vendor: VendorIcon,
};

type NewMsg = Msg extends infer M ? (M extends { id: number } ? Omit<M, 'id'> : never) : never;

interface ActionState {
  status: 'idle' | 'saving' | 'saved' | 'failed' | 'discarded';
  /** Shown under the PIN field when the PIN was missing / wrong (the card stays open). */
  pinError?: string;
  label?: string;
  link?: string | null;
  error?: string;
  photos?: { attached: number; total: number };
  /** Saved, but it repeats an earlier request (backend wording, from the duplicate check). */
  warning?: string;
}

const AMOUNT_COLS = /(total|amount|grandTotal|balance|price)$/i;
const AGG_COL = /^_(count|sum|avg|min|max)(?:\.(.+))?$/;
const VOICE_MODE_KEY = 'mikoVoiceMode';
// Voice mode: stop listening after this much quiet once the user has spoken, or give up if they never do.
const SILENCE_STOP_MS = 1600;
const NO_SPEECH_STOP_MS = 10_000;
const SPEECH_LEVEL = 0.035;

const readVoiceMode = () => {
  try {
    return localStorage.getItem(VOICE_MODE_KEY) === '1';
  } catch {
    return false;
  }
};
const STATUS_COLS = /(status|type)$/i;
const DATE_VALUE = /^\d{4}-\d{2}-\d{2}T/;

const MAX_PHOTOS = 3;
// Miko's drawer sits above page dialogs (tooltip + 100); the camera preview must sit above the drawer.
const CAMERA_Z = 1700;
const MAX_PHOTO_EDGE = 1600;
const MAX_PDF_BYTES = 5 * 1024 * 1024;
const isPdfUrl = (src: string) => src.startsWith('data:application/pdf');

/** Reads a PDF as a data URL (PDFs are sent as they are, not re-encoded). */
function pdfToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('unreadable pdf'));
    r.readAsDataURL(file);
  });
}

/** Shrinks a camera/gallery photo to a JPEG data URL small enough to send in a chat message. */
async function photoToDataUrl(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('unreadable image'));
      el.src = url;
    });
    const scale = Math.min(1, MAX_PHOTO_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no canvas');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.8);
  } finally {
    URL.revokeObjectURL(url);
  }
}

type MicState = 'idle' | 'recording' | 'transcribing';

const MIC_MAX_MS = 120_000;
const MIC_LIVE_EVERY_MS = 3_000;
const AUDIO_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];

const micSupported = () =>
  typeof window !== 'undefined' &&
  !!navigator.mediaDevices?.getUserMedia &&
  typeof window.MediaRecorder !== 'undefined';

const pickAudioType = () =>
  MediaRecorder.isTypeSupported
    ? (AUDIO_TYPES.find((ty) => MediaRecorder.isTypeSupported(ty)) ?? '')
    : '';

const joinSpeech = (base: string, spoken: string) => [base, spoken].filter(Boolean).join(' ');

const formatMicTime = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(new Error('unreadable audio'));
    r.readAsDataURL(blob);
  });
}

interface Props {
  open: boolean;
  onClose: () => void;
}

export default function AssistantDrawer({ open, onClose }: Props) {
  const { t, i18n } = useTranslation('assistant');
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [messages, setMessages] = useState<Msg[]>([]);
  const [actions, setActions] = useState<Record<string, ActionState>>({});
  // Cards changed through Edit: the server's latest summary and form for that proposal.
  const [edited, setEdited] = useState<Record<string, { summary: ActionSummary; edit: EditState | null }>>({});
  const [editors, setEditors] = useState<Record<string, Editor>>({});
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  // The message being worked on carries a photo / PDF (reading it takes a little longer).
  const [readingPhoto, setReadingPhoto] = useState(false);
  const [mic, setMic] = useState<MicState>('idle');
  const [micSeconds, setMicSeconds] = useState(0);
  const [photos, setPhotos] = useState<{ id: number; dataUrl: string }[]>([]);
  // The guided flow in progress and the documents already read for it (kept server-side by id).
  const [flow, setFlow] = useState<string | null>(null);
  const [docs, setDocs] = useState<DocumentNote[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const quickFileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  const historyRef = useRef<GeminiContent[]>([]);
  const idRef = useRef(0);
  const endRef = useRef<HTMLDivElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const chunksSentRef = useRef(0);
  const sessionRef = useRef(0);
  const liveBusyRef = useRef(false);
  const liveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const baseRef = useRef('');
  const startedAtRef = useRef(0);

  // PINs typed on cards that need one (approve / record a payment, cancel).
  const [pins, setPins] = useState<Record<string, string>>({});
  const [activityOpen, setActivityOpen] = useState(false);
  // Voice mode: speak → sent on its own → the reply is read aloud → Miko listens again.
  const [voiceMode, setVoiceMode] = useState(readVoiceMode);
  const [speakingId, setSpeakingId] = useState<number | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const voiceModeRef = useRef(voiceMode);
  voiceModeRef.current = voiceMode;
  const vadRef = useRef<{ ctx: AudioContext; timer: ReturnType<typeof setInterval> } | null>(null);
  // Latest versions of callbacks used from recorder / audio events (which keep the closure of when they were set).
  const sendRef = useRef<(raw: string) => Promise<void>>(async () => undefined);
  const startRecordingRef = useRef<() => Promise<void>>(async () => undefined);

  // Daily site progress: the same upload form as Construction Progress (no AI call, nothing guessed).
  const user = useAuthStore((s) => s.user);
  const canUploadProgress =
    !!user && hasPermission(user.role, Permission.UPLOAD_PHOTOS, user.extraPermissions) && !moduleSwitchedOff(user, 'constructionProgress');
  const [progressUpload, setProgressUpload] = useState(false);
  const { data: progressStages } = useQuery({
    queryKey: ['/progress-stages'],
    queryFn: async () => (await api.get('/progress-stages')).data as StagesData,
    enabled: open && progressUpload,
  });

  const { data: flowData } = useQuery<{ simple: boolean; flows: FlowOption[] }>({
    queryKey: ['assistant-flows'],
    queryFn: async () => {
      const d = (await api.get('/assistant/flows')).data;
      return { simple: !!d?.simple, flows: d?.flows ?? [] };
    },
    enabled: open,
    staleTime: 5 * 60 * 1000,
  });
  const flowOptions = flowData?.flows ?? [];
  /** Simple mode (Head of Construction): one big upload button, one big Yes. */
  const simple = flowData?.simple ?? false;

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, actions, busy]);

  const addMsg = useCallback((m: NewMsg) => {
    idRef.current += 1;
    setMessages((prev) => [...prev, { ...m, id: idRef.current } as Msg]);
  }, []);

  const errorText = useCallback(
    (err: any): string => {
      const code = err?.response?.data?.code;
      if (code === 'ASSISTANT_LIMIT') return t('errors.limit');
      if (code === 'ASSISTANT_DISABLED') return t('errors.disabled');
      if (err?.response?.status === 429) return t('errors.busy');
      return t('errors.generic');
    },
    [t],
  );

  const addPhotos = useCallback(
    async (files: File[]) => {
      const room = MAX_PHOTOS - photos.length;
      if (room <= 0) {
        addMsg({ role: 'error', text: t('photoMax', { n: MAX_PHOTOS }) });
        return;
      }
      for (const file of files.slice(0, room)) {
        try {
          const isPdf = file.type === 'application/pdf' || /.pdf$/i.test(file.name);
          if (isPdf && file.size > MAX_PDF_BYTES) {
            addMsg({ role: 'error', text: t('pdfTooBig') });
            continue;
          }
          const dataUrl = isPdf ? await pdfToDataUrl(file) : await photoToDataUrl(file);
          idRef.current += 1;
          const id = idRef.current;
          setPhotos((prev) => (prev.length >= MAX_PHOTOS ? prev : [...prev, { id, dataUrl }]));
        } catch {
          addMsg({ role: 'error', text: t('photoError') });
        }
      }
      if (files.length > room) addMsg({ role: 'error', text: t('photoMax', { n: MAX_PHOTOS }) });
    },
    [photos.length, addMsg, t],
  );

  /** Sends a recording to the server; the server returns the words as text. */
  const transcribe = async (blob: Blob, live: boolean): Promise<string> => {
    const audio = await blobToBase64(blob);
    const { data } = await api.post(
      '/assistant/transcribe',
      {
        audio,
        mimeType: blob.type.split(';')[0] || 'audio/webm',
        language: i18n.language?.startsWith('te') ? 'te' : 'en',
        live,
      },
      { timeout: 90_000 },
    );
    return String(data.text ?? '').trim();
  };

  const stopVad = () => {
    const vad = vadRef.current;
    vadRef.current = null;
    if (!vad) return;
    clearInterval(vad.timer);
    void vad.ctx.close().catch(() => undefined);
  };

  /** Voice mode: ends the recording on its own after a pause in speech (no button press needed). */
  const startVad = (stream: MediaStream, onQuiet: () => void, onNoSpeech: () => void) => {
    stopVad();
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    try {
      const ctx = new Ctx();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      const buf = new Float32Array(analyser.fftSize);
      const started = Date.now();
      let heard = false;
      let lastLoud = Date.now();
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
        const level = Math.sqrt(sum / buf.length);
        const now = Date.now();
        if (level > SPEECH_LEVEL) {
          heard = true;
          lastLoud = now;
        }
        if (heard && now - lastLoud > SILENCE_STOP_MS) {
          stopVad();
          onQuiet();
        } else if (!heard && now - started > NO_SPEECH_STOP_MS) {
          stopVad();
          onNoSpeech();
        }
      }, 120);
      vadRef.current = { ctx, timer };
    } catch {
      /* no silence detection: the user taps stop */
    }
  };

  /** Drops the recording without transcribing it (new chat, closing Miko, leaving the page). */
  const cancelRecording = useCallback(() => {
    stopVad();
    sessionRef.current += 1;
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (liveTimerRef.current) clearInterval(liveTimerRef.current);
    liveTimerRef.current = null;
    if (rec && rec.state !== 'inactive') rec.stop();
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    chunksRef.current = [];
    setMic('idle');
  }, []);

  const stopRecording = useCallback(() => {
    const rec = recorderRef.current;
    // Stopping fires onstop, which transcribes the whole clip.
    if (rec && rec.state !== 'inactive') rec.stop();
  }, []);

  /** Full-clip transcription once the user stops; replaces the live preview. */
  const finishRecording = async (session: number, mime: string) => {
    if (session !== sessionRef.current) return;
    stopVad();
    if (liveTimerRef.current) clearInterval(liveTimerRef.current);
    liveTimerRef.current = null;
    streamRef.current?.getTracks().forEach((tr) => tr.stop());
    streamRef.current = null;
    recorderRef.current = null;
    const blob = new Blob(chunksRef.current, { type: mime || 'audio/webm' });
    chunksRef.current = [];
    if (blob.size === 0) {
      setMic('idle');
      addMsg({ role: 'error', text: t('micError') });
      return;
    }
    setMic('transcribing');
    try {
      const text = await transcribe(blob, false);
      if (session !== sessionRef.current) return;
      const spoken = joinSpeech(baseRef.current, text);
      if (voiceModeRef.current && text) {
        // Voice mode sends what was said straight away.
        setInput('');
        setMic('idle');
        void sendRef.current(spoken);
        return;
      }
      setInput(spoken);
      if (!text) addMsg({ role: 'error', text: t('micEmpty') });
    } catch (err) {
      if (session !== sessionRef.current) return;
      setInput(baseRef.current);
      const status = (err as { response?: { status?: number } })?.response?.status;
      addMsg({ role: 'error', text: status === 429 ? t('errors.busy') : t('micError') });
    } finally {
      if (session === sessionRef.current) setMic('idle');
    }
  };

  /** Live preview: transcribes everything said so far every few seconds while the user keeps talking. */
  const livePass = async (session: number) => {
    const rec = recorderRef.current;
    if (liveBusyRef.current || session !== sessionRef.current || !rec || rec.state !== 'recording')
      return;
    const seen = chunksRef.current.length;
    if (seen === 0 || seen === chunksSentRef.current) return;
    liveBusyRef.current = true;
    try {
      const text = await transcribe(new Blob(chunksRef.current, { type: rec.mimeType }), true);
      chunksSentRef.current = seen;
      if (session === sessionRef.current && recorderRef.current?.state === 'recording' && text)
        setInput(joinSpeech(baseRef.current, text));
    } catch {
      /* best effort: the final pass reports any error */
    } finally {
      liveBusyRef.current = false;
    }
  };

  const startRecording = async () => {
    if (mic !== 'idle' || busy) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
    } catch {
      addMsg({ role: 'error', text: t('micDenied') });
      return;
    }
    const session = sessionRef.current + 1;
    sessionRef.current = session;
    let recorder: MediaRecorder;
    try {
      const type = pickAudioType();
      recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
    } catch {
      stream.getTracks().forEach((tr) => tr.stop());
      addMsg({ role: 'error', text: t('micError') });
      return;
    }
    baseRef.current = input.trim();
    chunksRef.current = [];
    chunksSentRef.current = 0;
    streamRef.current = stream;
    recorderRef.current = recorder;
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data);
    };
    recorder.onstop = () => void finishRecording(session, recorder.mimeType);
    // A chunk every second: each chunk after the first only adds to the clip, so the clip so far is always playable.
    recorder.start(1000);
    startedAtRef.current = Date.now();
    setMicSeconds(0);
    setMic('recording');
    liveTimerRef.current = setInterval(() => void livePass(session), MIC_LIVE_EVERY_MS);
    if (voiceModeRef.current) {
      startVad(
        stream,
        () => {
          if (recorder.state !== 'inactive') recorder.stop();
        },
        () => cancelRecording(),
      );
    }
  };
  startRecordingRef.current = startRecording;

  const stopSpeaking = useCallback(() => {
    const audio = audioRef.current;
    audioRef.current = null;
    if (audio) {
      audio.onended = null;
      audio.pause();
    }
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
    audioUrlRef.current = null;
    setSpeakingId(null);
  }, []);

  /** Reads a reply aloud. In voice mode Miko listens again when it finishes (`thenListen`). */
  const speak = useCallback(
    async (id: number, text: string, thenListen = false) => {
      stopSpeaking();
      if (!text.trim()) return;
      setSpeakingId(id);
      try {
        const { data } = await api.post(
          '/assistant/speak',
          { text, language: i18n.language?.startsWith('te') ? 'te' : 'en' },
          { responseType: 'blob', timeout: 60_000 },
        );
        const url = URL.createObjectURL(data as Blob);
        audioUrlRef.current = url;
        const audio = new Audio(url);
        audioRef.current = audio;
        audio.onended = () => {
          stopSpeaking();
          if (thenListen && voiceModeRef.current) void startRecordingRef.current();
        };
        await audio.play();
      } catch {
        setSpeakingId(null);
        addMsg({ role: 'error', text: t('speakError') });
      }
    },
    [i18n.language, stopSpeaking, addMsg, t],
  );

  const toggleVoiceMode = () => {
    const next = !voiceMode;
    setVoiceMode(next);
    try {
      localStorage.setItem(VOICE_MODE_KEY, next ? '1' : '0');
    } catch {
      /* storage blocked (iOS private mode): the choice lasts for this session */
    }
    if (!next) {
      stopSpeaking();
      stopVad();
    }
  };

  // Clock on screen, and the two-minute cap.
  useEffect(() => {
    if (mic !== 'recording') return undefined;
    const tick = () => {
      const ms = Date.now() - startedAtRef.current;
      setMicSeconds(Math.floor(ms / 1000));
      if (ms >= MIC_MAX_MS) stopRecording();
    };
    const id = setInterval(tick, 500);
    return () => clearInterval(id);
  }, [mic, stopRecording]);

  // Leaving the page or closing Miko drops any recording in progress and stops reading aloud.
  useEffect(
    () => () => {
      cancelRecording();
      stopSpeaking();
    },
    [cancelRecording, stopSpeaking],
  );
  useEffect(() => {
    if (!open) {
      cancelRecording();
      stopSpeaking();
    }
  }, [open, cancelRecording, stopSpeaking]);

  /**
   * Sends one message. `opts.flow` starts a guided flow (from the menu); `opts.files`
   * sends photos picked straight from a quick-reply button instead of the tray.
   */
  const send = useCallback(
    async (raw: string, opts: { flow?: string | null; files?: string[] } = {}) => {
      const typed = raw.trim();
      const sending = opts.files ?? photos.map((p) => p.dataUrl);
      if ((!typed && sending.length === 0) || busy || mic !== 'idle') return;
      const text = typed || t('photoDefault');
      const activeFlow = opts.flow !== undefined ? opts.flow : flow;
      // Starting a flow from the menu begins with no documents from an earlier one.
      const docIds = opts.flow !== undefined ? [] : docs.map((d) => d.id);
      if (opts.flow !== undefined) setFlow(opts.flow);
      if (!opts.files) {
        setInput('');
        setPhotos([]);
      }
      addMsg({ role: 'user', text, images: sending });
      setBusy(true);
      setReadingPhoto(sending.length > 0);
      try {
        const { data } = await api.post(
          '/assistant/chat',
          {
            message: text,
            history: historyRef.current,
            images: sending.map((src) => ({
              mimeType: isPdfUrl(src) ? 'application/pdf' : 'image/jpeg',
              data: src.split(',')[1],
            })),
            ...(activeFlow ? { flow: activeFlow } : {}),
            ...(docIds.length ? { documentIds: docIds } : {}),
          },
          { timeout: 180_000 },
        ); // reading a document and looking up records can take well over the default 30 s
        historyRef.current = data.history ?? [];
        setFlow(data.flow ?? null);
        if (data.document) setDocs((prev) => [...prev, data.document as DocumentNote]);
        addMsg({
          role: 'assistant',
          text: data.reply ?? '',
          tables: data.tables ?? [],
          pending: data.pending ?? [],
          ask: data.ask ?? null,
          document: data.document ?? null,
          notice: data.notice ?? null,
        });
        if (voiceModeRef.current && data.reply) {
          // Cards wait for a tap, so Miko only listens again when there is none.
          void speak(idRef.current, String(data.reply), !(data.pending ?? []).length);
        }
      } catch (err) {
        addMsg({ role: 'error', text: errorText(err) });
      } finally {
        setBusy(false);
      }
    },
    [busy, mic, photos, flow, docs, addMsg, errorText, t, speak],
  );
  sendRef.current = send;

  /** Reads photos / PDFs picked from a quick-reply button and sends them right away. */
  const sendFiles = useCallback(
    async (files: File[]) => {
      const urls: string[] = [];
      for (const file of files.slice(0, MAX_PHOTOS)) {
        try {
          const isPdf = file.type === 'application/pdf' || /.pdf$/i.test(file.name);
          if (isPdf && file.size > MAX_PDF_BYTES) {
            addMsg({ role: 'error', text: t('pdfTooBig') });
            continue;
          }
          urls.push(isPdf ? await pdfToDataUrl(file) : await photoToDataUrl(file));
        } catch {
          addMsg({ role: 'error', text: t('photoError') });
        }
      }
      if (urls.length) await send('', { files: urls });
    },
    [send, addMsg, t],
  );

  const startFlow = (id: string) => {
    if (busy) return;
    setDocs([]);
    if (id === 'site_bill') {
      // Nothing to look up first: ask for the bill straight away (no waiting on the server).
      setFlow(id);
      addMsg({ role: 'assistant', text: t('siteBillAsk'), tables: [], pending: [], ask: { question: t('siteBillAsk'), options: [], askPhoto: true }, document: null });
      return;
    }
    void send(t(`flows.${id}.start`, { defaultValue: id }), { flow: id });
  };

  const stopFlow = () => {
    setFlow(null);
    setDocs([]);
    addMsg({ role: 'menu' });
  };

  const setAction = (id: string, patch: ActionState) =>
    setActions((prev) => ({ ...prev, [id]: patch }));

  const PIN_ERRORS: Record<string, string> = {
    PIN_REQUIRED: 'pinHint',
    PIN_WRONG: 'pinWrong',
    PIN_LOCKED: 'pinLocked',
    PIN_NOT_SET: 'pinNotSet',
  };

  const confirm = async (a: PendingAction) => {
    const pin = a.needsPin ? (pins[a.id] ?? '').trim() : undefined;
    if (a.needsPin && !/^\d{4,6}$/.test(pin ?? '')) {
      setAction(a.id, { status: 'idle', pinError: t('pinHint') });
      return;
    }
    setAction(a.id, { status: 'saving' });
    try {
      const { data } = await api.post(`/assistant/actions/${a.id}/confirm`, pin ? { pin } : {});
      historyRef.current = [...historyRef.current, ...(data.historyAppend ?? [])];
      setPins((prev) => {
        const rest = { ...prev };
        delete rest[a.id];
        return rest;
      });
      setAction(a.id, {
        status: 'saved',
        label: data.result?.label,
        link: data.result?.link,
        photos: data.result?.photos,
        warning: data.result?.warning,
      });
      void queryClient.invalidateQueries();
      // Approvals, payments... keep the conversation where it is; only a create ends its flow.
      if (a.verb === 'action') return;
      const flowTool = flowOptions.find((f) => f.id === flow)?.tool;
      if (flow && flowTool && flowTool !== a.tool) {
        // A step on the way (e.g. the vendor an invoice needs): carry on with the flow.
        void send(t('continueAfterSave'));
      } else {
        setFlow(null);
        setDocs([]);
        addMsg({ role: 'menu' });
      }
    } catch (err: any) {
      const body = err?.response?.data;
      // A missing / wrong PIN keeps the card open for another try.
      if (body?.code && PIN_ERRORS[body.code]) {
        setPins((prev) => ({ ...prev, [a.id]: '' }));
        setAction(a.id, { status: 'idle', pinError: t(PIN_ERRORS[body.code]) });
        return;
      }
      if (body?.historyAppend) historyRef.current = [...historyRef.current, ...body.historyAppend];
      setAction(a.id, { status: 'failed', error: body?.error ?? errorText(err) });
    }
  };

  const discard = async (a: PendingAction) => {
    setAction(a.id, { status: 'discarded' });
    try {
      await api.post(`/assistant/actions/${a.id}/cancel`);
    } catch {
      /* best effort — the proposal also expires on its own */
    }
  };

  const openEditor = (a: PendingAction) => {
    const edit = (edited[a.id] ?? a).edit;
    if (!edit) return;
    setEditors((prev) => ({
      ...prev,
      [a.id]: {
        fields: Object.fromEntries(edit.fields.map((f) => [f.key, f.value])),
        rows: (edit.items?.rows ?? []).map((values, i) => ({ src: i, values: { ...values } })),
        saving: false,
      },
    }));
  };

  const closeEditor = (id: string) =>
    setEditors((prev) => {
      const rest = { ...prev };
      delete rest[id];
      return rest;
    });

  const patchEditor = (id: string, fn: (e: Editor) => Editor) =>
    setEditors((prev) => (prev[id] ? { ...prev, [id]: fn(prev[id]) } : prev));

  const saveEdit = async (a: PendingAction) => {
    const ed = editors[a.id];
    const edit = (edited[a.id] ?? a).edit;
    if (!ed || !edit || ed.saving) return;
    patchEditor(a.id, (e) => ({ ...e, saving: true, error: undefined }));
    try {
      const { data } = await api.patch(`/assistant/actions/${a.id}`, {
        fields: ed.fields,
        ...(edit.items ? { items: ed.rows } : {}),
      });
      setEdited((prev) => ({ ...prev, [a.id]: { summary: data.summary, edit: data.edit ?? null } }));
      closeEditor(a.id);
    } catch (err) {
      const res = (err as { response?: { status?: number; data?: { error?: string } } })?.response;
      const msg =
        res?.status === 409 || res?.status === 410 || res?.status === 404
          ? t('edit.gone')
          : (res?.data?.error ?? errorText(err));
      patchEditor(a.id, (e) => ({ ...e, saving: false, error: msg }));
    }
  };

  /** One input of the Edit form. */
  const editInput = (
    def: Omit<EditField, 'value'>,
    value: string,
    label: string,
    onChange: (v: string) => void,
    sx?: object,
  ) => (
    <TextField
      key={def.key}
      size="small"
      label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      select={def.kind === 'select'}
      type={def.kind === 'date' ? 'date' : 'text'}
      inputProps={def.kind === 'number' ? { inputMode: 'decimal' } : undefined}
      InputLabelProps={def.kind === 'date' ? { shrink: true } : undefined}
      sx={sx}
    >
      {def.kind === 'select' && [
        <MenuItem key="" value="">
          —
        </MenuItem>,
        ...(def.options ?? []).map((o) => (
          <MenuItem key={o} value={o}>
            {enumLabel(o)}
          </MenuItem>
        )),
      ]}
    </TextField>
  );

  const newChat = () => {
    cancelRecording();
    stopSpeaking();
    setPins({});
    historyRef.current = [];
    setMessages([]);
    setActions({});
    setInput('');
    setPhotos([]);
    setFlow(null);
    setDocs([]);
    setEdited({});
    setEditors({});
  };

  const go = (link: string | null) => {
    if (!link) return;
    onClose();
    navigate(link);
  };

  const cellValue = (col: string, v: unknown): string => {
    if (v === null || v === undefined || v === '') return '—';
    if (typeof v === 'string' && DATE_VALUE.test(v)) return formatDate(v);
    if (AMOUNT_COLS.test(col) && !Number.isNaN(Number(v))) return formatCurrency(v);
    if (STATUS_COLS.test(col)) return enumLabel(v);
    return String(v);
  };

  const colLabel = (col: string): string => {
    // Totals from a data question: "_sum.grandTotal" -> "Total Grand total", "_count" -> "Count".
    const agg = AGG_COL.exec(col);
    if (agg) return agg[2] ? t(`agg.${agg[1]}`, { col: colLabel(agg[2]) }) : t('agg.count');
    // A group named after its record: "vendorIdLabel" -> "Vendor".
    if (/IdLabel$/.test(col)) return colLabel(col.replace(/Label$/, ''));
    // "createdByUser.name" with no label of its own reads as its record ("Created by").
    const fallback = col.includes('.') ? colLabel(col.split('.')[0]) : col;
    return t(`col.${col.replace(/\./g, '_')}`, { defaultValue: fallback });
  };

  const examples = [t('exData1'), t('exData2'), t('ex1'), t('ex3')];

  /** Simple mode start screen and "what next": just two huge buttons. */
  const renderSimpleStart = () => (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, mt: 2 }}>
      <Typography variant="h5" sx={{ fontWeight: 700, textAlign: 'center' }}>
        {t('simple.title')}
      </Typography>
      <CameraCapture big text={t('simple.camera')} onCapture={(file) => void sendFiles([file])} disabled={busy} zIndex={CAMERA_Z} />
      <Button
        variant="outlined"
        size="large"
        fullWidth
        startIcon={<AttachIcon />}
        onClick={() => quickFileRef.current?.click()}
        disabled={busy}
        sx={{ py: 1.75, fontSize: '1.1rem' }}
      >
        {t('simple.gallery')}
      </Button>
    </Box>
  );

  const flowLabel = (id: string) => t(`flows.${id}.label`, { defaultValue: id });

  /** The "what would you like to create?" buttons (start screen and after each save). */
  const renderMenu = (title: string, compact: boolean) => (
    <Box>
      <Typography variant={compact ? 'subtitle2' : 'subtitle1'} sx={{ fontWeight: 600, mb: 1 }}>
        {title}
      </Typography>
      <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1 }}>
        {flowOptions.map((f) => {
          const Icon = FLOW_ICONS[f.id] ?? DocumentIcon;
          return (
            <Button
              key={f.id}
              variant="outlined"
              size={compact ? 'small' : 'medium'}
              startIcon={<Icon />}
              onClick={() => startFlow(f.id)}
              disabled={busy}
              sx={{ justifyContent: 'flex-start', textAlign: 'left', textTransform: 'none', lineHeight: 1.25 }}
            >
              {flowLabel(f.id)}
            </Button>
          );
        })}
        {canUploadProgress && (
          <Button
            variant="outlined"
            size={compact ? 'small' : 'medium'}
            startIcon={<CameraIcon />}
            onClick={() => setProgressUpload(true)}
            disabled={busy}
            sx={{ justifyContent: 'flex-start', textAlign: 'left', textTransform: 'none', lineHeight: 1.25 }}
          >
            {t('progressUpload')}
          </Button>
        )}
      </Box>
    </Box>
  );

  const hasMenu = flowOptions.length > 0 || canUploadProgress;
  const lastId = messages.length ? messages[messages.length - 1].id : -1;

  return (
    <>
    {canUploadProgress && (
      <ProgressUploadDialog
        open={open && progressUpload}
        onClose={() => setProgressUpload(false)}
        stages={progressStages?.stages ?? []}
        onQueued={(count) => {
          addMsg({ role: 'assistant', text: t('progressSaved', { count }), tables: [], pending: [], ask: null, document: null });
          addMsg({ role: 'menu' });
        }}
      />
    )}
    <Drawer
      data-edit-keep
      anchor="right"
      // Out of the way while the upload form is up; the chat is still there afterwards.
      open={open && !progressUpload}
      onClose={onClose}
      // Above page dialogs, menus and snackbars so Miko is never hidden behind them.
      sx={{ zIndex: (theme) => theme.zIndex.tooltip + 100 }}
      PaperProps={{
        sx: {
          width: { xs: '100%', sm: 460 },
          display: 'flex',
          flexDirection: 'column',
          position: 'relative',
        },
        onDragEnter: (e: React.DragEvent) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          dragDepth.current += 1;
          setDragging(true);
        },
        onDragOver: (e: React.DragEvent) => {
          if (e.dataTransfer.types.includes('Files')) e.preventDefault();
        },
        onDragLeave: () => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        },
        onDrop: (e: React.DragEvent) => {
          e.preventDefault();
          dragDepth.current = 0;
          setDragging(false);
          const files = Array.from(e.dataTransfer.files).filter(
            (f) =>
              f.type.startsWith('image/') || f.type === 'application/pdf' || /.pdf$/i.test(f.name),
          );
          if (files.length === 0) addMsg({ role: 'error', text: t('photoError') });
          else if (!busy) void addPhotos(files);
        },
      }}
    >
      {dragging && (
        <Box
          sx={{
            position: 'absolute',
            inset: 0,
            zIndex: 10,
            bgcolor: 'rgba(25,118,210,0.12)',
            border: 3,
            borderStyle: 'dashed',
            borderColor: 'primary.main',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            pointerEvents: 'none',
          }}
        >
          <Typography variant="h6" color="primary">
            {t('dropHere')}
          </Typography>
        </Box>
      )}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 1,
          px: 2,
          py: 1.25,
          borderBottom: 1,
          borderColor: 'divider',
        }}
      >
        <AssistantIcon color="primary" />
        <Typography variant="h6" sx={{ flexGrow: 1 }}>
          {t('title')}
        </Typography>
        {micSupported() && (
          <Tooltip title={voiceMode ? t('voiceModeOn') : `${t('voiceMode')} · ${t('voiceModeOff')}`}>
            <IconButton
              onClick={toggleVoiceMode}
              color={voiceMode ? 'primary' : 'default'}
              aria-label={t('voiceMode')}
              aria-pressed={voiceMode}
            >
              <VoiceModeIcon />
            </IconButton>
          </Tooltip>
        )}
        <Tooltip title={t('activity.open')}>
          <IconButton onClick={() => setActivityOpen(true)} aria-label={t('activity.open')}>
            <ActivityIcon />
          </IconButton>
        </Tooltip>
        <Tooltip title={t('newChat')}>
          <span>
            <IconButton
              onClick={newChat}
              disabled={busy || messages.length === 0}
              aria-label={t('newChat')}
            >
              <NewChatIcon />
            </IconButton>
          </span>
        </Tooltip>
        <IconButton onClick={onClose} aria-label={t('close')}>
          <CloseIcon />
        </IconButton>
      </Box>

      {flow && (
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            px: 2,
            py: 0.75,
            borderBottom: 1,
            borderColor: 'divider',
            bgcolor: 'action.hover',
            flexWrap: 'wrap',
          }}
        >
          <Chip
            size="small"
            color="primary"
            icon={(() => {
              const Icon = FLOW_ICONS[flow] ?? DocumentIcon;
              return <Icon />;
            })()}
            label={t('creating', { name: flowLabel(flow) })}
            onDelete={busy ? undefined : stopFlow}
            deleteIcon={<CloseIcon aria-label={t('stopFlow')} />}
          />
          {docs.length > 0 ? (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <AttachIcon sx={{ fontSize: 14 }} />
              {t('docsAttached', { count: docs.length })}
            </Typography>
          ) : (
            <Typography variant="caption" color="text.secondary" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <CameraIcon sx={{ fontSize: 14 }} />
              {t('scanHint')}
            </Typography>
          )}
        </Box>
      )}

      <Box
        sx={{
          flex: 1,
          overflowY: 'auto',
          px: 2,
          py: 2,
          display: 'flex',
          flexDirection: 'column',
          gap: 1.5,
        }}
      >
        {messages.length === 0 && simple && renderSimpleStart()}
        {messages.length === 0 && !simple && (
          <Box sx={{ mt: 1 }}>
            <Box sx={{ textAlign: 'center', mb: 2 }}>
              <Typography variant="h6" gutterBottom>
                {t('welcomeTitle')}
              </Typography>
              <Typography variant="body2" color="text.secondary">
                {t('menuHint')}
              </Typography>
            </Box>
            {hasMenu && renderMenu(t('menuTitle'), false)}
            <Typography variant="subtitle2" sx={{ fontWeight: 600, mt: 2.5, mb: 1 }}>
              {t('menuOr')}
            </Typography>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, alignItems: 'stretch' }}>
              {examples.map((ex) => (
                <Chip
                  key={ex}
                  label={ex}
                  onClick={() => void send(ex)}
                  variant="outlined"
                  sx={{ height: 'auto', py: 0.75, '& .MuiChip-label': { whiteSpace: 'normal' } }}
                />
              ))}
            </Box>
          </Box>
        )}

        {messages.map((m) => {
          if (m.role === 'menu') {
            return m.id === lastId && hasMenu ? (
              <Box key={m.id}>{simple ? renderSimpleStart() : renderMenu(t('whatNext'), true)}</Box>
            ) : null;
          }
          if (m.role === 'user') {
            return (
              <Paper
                key={m.id}
                elevation={0}
                sx={{
                  alignSelf: 'flex-end',
                  maxWidth: '85%',
                  px: 1.5,
                  py: 1,
                  bgcolor: 'primary.main',
                  color: 'primary.contrastText',
                  borderRadius: 2,
                  whiteSpace: 'pre-wrap',
                }}
              >
                {m.images && m.images.length > 0 && (
                  <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mb: m.text ? 0.75 : 0 }}>
                    {m.images.map((src, i) =>
                      isPdfUrl(src) ? (
                        <Box
                          key={i}
                          sx={{
                            width: 72,
                            height: 72,
                            borderRadius: 1,
                            bgcolor: 'rgba(255,255,255,0.2)',
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            justifyContent: 'center',
                          }}
                        >
                          <PdfIcon />
                          <Typography variant="caption">PDF</Typography>
                        </Box>
                      ) : (
                        <Box
                          key={i}
                          component="img"
                          src={src}
                          alt=""
                          sx={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 1 }}
                        />
                      ),
                    )}
                  </Box>
                )}
                <Typography variant="body2">{m.text}</Typography>
              </Paper>
            );
          }
          if (m.role === 'error') {
            return (
              <Alert key={m.id} severity="error" sx={{ alignSelf: 'stretch' }}>
                {m.text}
              </Alert>
            );
          }
          return (
            <Box
              key={m.id}
              sx={{ alignSelf: 'stretch', display: 'flex', flexDirection: 'column', gap: 1 }}
            >
              {m.notice && (
                <Alert
                  severity={m.notice.key === 'siteBillOverLimit' ? 'warning' : 'info'}
                  sx={{ alignSelf: 'stretch', ...(simple ? { fontSize: '1.05rem' } : {}) }}
                >
                  {t(`notice.${m.notice.key}`, m.notice.values)}
                </Alert>
              )}
              {m.text && !m.notice && (
                <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.25, maxWidth: '100%' }}>
                  <Paper
                    variant="outlined"
                    sx={{
                      px: 1.5,
                      py: 1,
                      borderRadius: 2,
                      maxWidth: '92%',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    <Typography variant="body2">{m.text}</Typography>
                  </Paper>
                  <Tooltip title={speakingId === m.id ? t('stopSpeaking') : t('speak')}>
                    <IconButton
                      size="small"
                      onClick={() => (speakingId === m.id ? stopSpeaking() : void speak(m.id, m.text))}
                      aria-label={speakingId === m.id ? t('stopSpeaking') : t('speak')}
                      sx={{ mt: 0.25 }}
                    >
                      {speakingId === m.id ? <StopSpeakIcon fontSize="small" /> : <SpeakIcon fontSize="small" />}
                    </IconButton>
                  </Tooltip>
                </Box>
              )}

              {m.document && (
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, alignSelf: 'flex-start', maxWidth: '92%' }}>
                  <Chip
                    size="small"
                    icon={<DocumentIcon />}
                    variant="outlined"
                    color={m.document.unclear ? 'warning' : 'default'}
                    label={[
                      t('docRead', { type: t(`docType.${m.document.documentType}`, { defaultValue: m.document.documentType }) }),
                      m.document.vendor,
                      m.document.lines ? t('docLines', { count: m.document.lines }) : null,
                      m.document.total != null ? formatCurrency(m.document.total) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    sx={{ height: 'auto', py: 0.5, '& .MuiChip-label': { whiteSpace: 'normal' } }}
                  />
                  {m.document.unclear && (
                    <Typography variant="caption" color="warning.main">
                      {t('docUnclear')}
                    </Typography>
                  )}
                </Box>
              )}

              {m.ask && m.id === lastId && !busy && (
                <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
                  {m.ask.options.map((o) => (
                    <Chip
                      key={o}
                      label={o}
                      color="primary"
                      variant="outlined"
                      clickable
                      onClick={() => void send(o)}
                      sx={{ height: 'auto', py: 0.5, maxWidth: '100%', '& .MuiChip-label': { whiteSpace: 'normal' } }}
                    />
                  ))}
                  {m.ask.askPhoto && (
                    <>
                      <CameraCapture
                        onCapture={(file) => void sendFiles([file])}
                        label
                        disabled={mic !== 'idle'}
                        zIndex={CAMERA_Z}
                      />
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={<AttachIcon />}
                        onClick={() => quickFileRef.current?.click()}
                        disabled={mic !== 'idle'}
                      >
                        {t('uploadFile')}
                      </Button>
                    </>
                  )}
                </Box>
              )}

              {m.tables.map((tb, i) => (
                <Paper key={i} variant="outlined" sx={{ overflowX: 'auto' }}>
                  {tb.rows.length === 0 ? (
                    <Typography variant="body2" color="text.secondary" sx={{ p: 1.5 }}>
                      {t('noRows')}
                    </Typography>
                  ) : (
                    <>
                      <Table size="small">
                        <TableHead>
                          <TableRow>
                            {tb.columns.map((c) => (
                              <TableCell key={c} sx={{ whiteSpace: 'nowrap', fontWeight: 600 }}>
                                {colLabel(c)}
                              </TableCell>
                            ))}
                          </TableRow>
                        </TableHead>
                        <TableBody>
                          {tb.rows.map((r) => (
                            <TableRow
                              key={r.id}
                              hover={!!r.link}
                              onClick={() => go(r.link)}
                              sx={{ cursor: r.link ? 'pointer' : 'default' }}
                            >
                              {tb.columns.map((c) => (
                                <TableCell key={c} sx={{ whiteSpace: 'nowrap' }}>
                                  {cellValue(c, r.values[c])}
                                </TableCell>
                              ))}
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ display: 'block', px: 1.5, py: 0.75 }}
                      >
                        {t('showing', { shown: tb.rows.length, total: tb.total })}
                      </Typography>
                    </>
                  )}
                </Paper>
              ))}

              {m.pending.map((a) => {
                const st = actions[a.id] ?? { status: 'idle' as const };
                const cur = edited[a.id] ?? a;
                const editor = st.status === 'idle' ? editors[a.id] : undefined;
                return (
                  <Paper
                    key={a.id}
                    variant="outlined"
                    sx={{ p: 1.5, borderColor: 'primary.main', borderWidth: 1.5 }}
                  >
                    <Typography variant="subtitle2" gutterBottom>
                      {t(`tool.${a.tool}`, { defaultValue: a.tool })}
                    </Typography>
                    <Box
                      sx={{
                        display: 'grid',
                        gridTemplateColumns: 'max-content 1fr',
                        columnGap: 1.5,
                        rowGap: 0.25,
                        mb: 1,
                        ...(editor ? { display: 'none' } : {}),
                      }}
                    >
                      {cur.summary.fields.map((f, i) => (
                        <Box key={i} sx={{ display: 'contents' }}>
                          <Typography variant="caption" color="text.secondary">
                            {t(`field.${f.key}`, { defaultValue: f.key })}
                          </Typography>
                          <Typography variant="body2" sx={{ wordBreak: 'break-word' }}>
                            {/^[A-Z_]{3,}$/.test(f.value) ? enumLabel(f.value) : f.value}
                          </Typography>
                        </Box>
                      ))}
                    </Box>

                    {cur.summary.items && cur.summary.items.length > 0 && (
                      <Box sx={{ overflowX: 'auto', mb: 1, ...(editor ? { display: 'none' } : {}) }}>
                        <Table size="small">
                          <TableHead>
                            <TableRow>
                              <TableCell>{t('item.material')}</TableCell>
                              <TableCell align="right">{t('item.qty')}</TableCell>
                              <TableCell align="right">{t('item.rate')}</TableCell>
                              <TableCell align="right">{t('item.amount')}</TableCell>
                            </TableRow>
                          </TableHead>
                          <TableBody>
                            {cur.summary.items.map((it, i) => (
                              <TableRow key={i}>
                                <TableCell>{it.name}</TableCell>
                                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                                  {[it.qty, it.unit].filter(Boolean).join(' ')}
                                </TableCell>
                                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                                  {it.rate ?? '—'}
                                </TableCell>
                                <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                                  {it.amount ?? '—'}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </Box>
                    )}

                    {cur.summary.totals?.map((tt, i) => (
                      <Box
                        key={i}
                        sx={{
                          display: editor ? 'none' : 'flex',
                          justifyContent: 'space-between',
                          fontWeight: tt.key === 'total' ? 700 : 400,
                        }}
                      >
                        <Typography variant="body2" sx={{ fontWeight: 'inherit' }}>
                          {t(`total.${tt.key}`, { defaultValue: tt.key })}
                        </Typography>
                        <Typography variant="body2" sx={{ fontWeight: 'inherit' }}>
                          {tt.value}
                        </Typography>
                      </Box>
                    ))}

                    {editor && cur.edit && (
                      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.25, mt: 0.5 }}>
                        {cur.edit.fields.map((f) =>
                          editInput(
                            f,
                            editor.fields[f.key] ?? '',
                            t(`edit.field.${f.key}`, { defaultValue: f.key }),
                            (v) => patchEditor(a.id, (e) => ({ ...e, fields: { ...e.fields, [f.key]: v } })),
                          ),
                        )}
                        {cur.edit.items && (
                          <>
                            <Typography variant="subtitle2" sx={{ mt: 0.5 }}>
                              {t('edit.items')}
                            </Typography>
                            {editor.rows.map((row, ri) => (
                              <Paper key={ri} variant="outlined" sx={{ p: 1, display: 'flex', flexDirection: 'column', gap: 1 }}>
                                {cur.edit!.items!.columns.map((c, ci) =>
                                  ci === 0
                                    ? (
                                      <Box key={c.key} sx={{ display: 'flex', gap: 0.5, alignItems: 'flex-start' }}>
                                        {editInput(
                                          c,
                                          row.values[c.key] ?? '',
                                          t(`edit.col.${c.key}`, { defaultValue: c.key }),
                                          (v) =>
                                            patchEditor(a.id, (e) => ({
                                              ...e,
                                              rows: e.rows.map((r, i) => (i === ri ? { ...r, values: { ...r.values, [c.key]: v } } : r)),
                                            })),
                                          { flex: 1 },
                                        )}
                                        <IconButton
                                          size="small"
                                          aria-label={t('edit.removeItem')}
                                          disabled={editor.rows.length <= 1}
                                          onClick={() =>
                                            patchEditor(a.id, (e) => ({ ...e, rows: e.rows.filter((_, i) => i !== ri) }))
                                          }
                                        >
                                          <RemoveIcon fontSize="small" />
                                        </IconButton>
                                      </Box>
                                    )
                                    : null,
                                )}
                                <Box sx={{ display: 'flex', gap: 1 }}>
                                  {cur.edit!.items!.columns.slice(1).map((c) =>
                                    editInput(
                                      c,
                                      row.values[c.key] ?? '',
                                      t(`edit.col.${c.key}`, { defaultValue: c.key }),
                                      (v) =>
                                        patchEditor(a.id, (e) => ({
                                          ...e,
                                          rows: e.rows.map((r, i) => (i === ri ? { ...r, values: { ...r.values, [c.key]: v } } : r)),
                                        })),
                                      { flex: 1, minWidth: 0 },
                                    ),
                                  )}
                                </Box>
                              </Paper>
                            ))}
                            <Button
                              size="small"
                              startIcon={<AddIcon />}
                              sx={{ alignSelf: 'flex-start' }}
                              onClick={() =>
                                patchEditor(a.id, (e) => ({
                                  ...e,
                                  rows: [
                                    ...e.rows,
                                    { src: null, values: Object.fromEntries(cur.edit!.items!.columns.map((c) => [c.key, ''])) },
                                  ],
                                }))
                              }
                            >
                              {t('edit.addItem')}
                            </Button>
                          </>
                        )}
                        {editor.error && (
                          <Alert severity="error" sx={{ py: 0 }}>
                            {editor.error}
                          </Alert>
                        )}
                        <Box sx={{ display: 'flex', gap: 1 }}>
                          <Button
                            variant="contained"
                            size="small"
                            disabled={editor.saving}
                            startIcon={editor.saving ? <CircularProgress size={14} /> : undefined}
                            onClick={() => void saveEdit(a)}
                          >
                            {t('edit.save')}
                          </Button>
                          <Button size="small" disabled={editor.saving} onClick={() => closeEditor(a.id)}>
                            {t('edit.cancel')}
                          </Button>
                        </Box>
                      </Box>
                    )}

                    <Box sx={{ mt: 1.5 }}>
                      {st.status === 'idle' && !editor && (
                        <>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ display: 'block', mb: 1 }}
                          >
                            {a.verb === 'action' ? t('actionNote') : t('reviewNote')}
                          </Typography>
                          {a.needsPin && (
                            <TextField
                              size="small"
                              type="password"
                              label={t('pinLabel')}
                              value={pins[a.id] ?? ''}
                              onChange={(e) => {
                                const v = e.target.value.replace(/\D/g, '').slice(0, 6);
                                setPins((prev) => ({ ...prev, [a.id]: v }));
                              }}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') void confirm(a);
                              }}
                              error={!!st.pinError}
                              helperText={st.pinError ?? t('pinHint')}
                              inputProps={{ inputMode: 'numeric', autoComplete: 'off', maxLength: 6 }}
                              sx={{ mb: 1, maxWidth: 220 }}
                            />
                          )}
                          <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
                            <Button
                              variant="contained"
                              size={simple ? 'large' : 'small'}
                              fullWidth={simple}
                              sx={simple ? { py: 1.5, fontSize: '1.2rem', fontWeight: 700 } : undefined}
                              onClick={() => void confirm(a)}
                            >
                              {a.note === 'site_bill_over_limit'
                                ? t(simple ? 'simple.yesMpr' : 'saveAsMpr')
                                : simple
                                  ? t('simple.yes')
                                  : a.verb === 'action'
                                    ? t('confirmAction')
                                    : t('confirm')}
                            </Button>
                            {cur.edit && !simple && (
                              <Button size="small" startIcon={<EditIcon />} onClick={() => openEditor(a)}>
                                {t('edit.button')}
                              </Button>
                            )}
                            <Button size={simple ? 'medium' : 'small'} onClick={() => void discard(a)}>
                              {simple ? t('simple.no') : t('discard')}
                            </Button>
                          </Box>
                        </>
                      )}
                      {st.status === 'saving' && (
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <CircularProgress size={16} />
                          <Typography variant="body2">{t('saving')}</Typography>
                        </Box>
                      )}
                      {st.status === 'saved' && (
                        <Alert severity="success" sx={{ py: 0 }}>
                          {a.verb === 'action' ? t('done') : t('saved')}: <strong>{st.label}</strong>{' '}
                          {st.link && (
                            <Link
                              component="button"
                              type="button"
                              onClick={() => go(st.link ?? null)}
                              sx={{ verticalAlign: 'baseline' }}
                            >
                              {t('openRecord')}{' '}
                              <OpenIcon sx={{ fontSize: 14, verticalAlign: 'middle' }} />
                            </Link>
                          )}
                          {st.photos && (
                            <Typography variant="caption" sx={{ display: 'block' }}>
                              {st.photos.attached === st.photos.total
                                ? t('photosSaved', { count: st.photos.attached })
                                : t('photosPartial', {
                                    attached: st.photos.attached,
                                    total: st.photos.total,
                                  })}
                            </Typography>
                          )}
                        </Alert>
                      )}
                      {st.status === 'saved' && st.warning && (
                        <Alert severity="warning" sx={{ py: 0, mt: 0.5 }}>{st.warning}</Alert>
                      )}
                      {st.status === 'failed' && (
                        <Alert severity="error" sx={{ py: 0 }}>
                          {t('failed')}: {st.error}
                        </Alert>
                      )}
                      {st.status === 'discarded' && (
                        <Typography variant="caption" color="text.secondary">
                          {t('discarded')}
                        </Typography>
                      )}
                    </Box>
                  </Paper>
                );
              })}
            </Box>
          );
        })}

        {busy && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, color: 'text.secondary' }}>
            <CircularProgress size={16} />
            <Typography variant="body2">{t(readingPhoto ? 'readingPhoto' : 'thinking')}</Typography>
          </Box>
        )}
        <div ref={endRef} />
      </Box>

      {photos.length > 0 && (
        <Box
          sx={{
            display: 'flex',
            gap: 1,
            px: 1.5,
            pt: 1.5,
            flexWrap: 'wrap',
            borderTop: 1,
            borderColor: 'divider',
          }}
        >
          {photos.map((p) => (
            <Box key={p.id} sx={{ position: 'relative' }}>
              {isPdfUrl(p.dataUrl) ? (
                <Box
                  sx={{
                    width: 64,
                    height: 64,
                    borderRadius: 1,
                    border: 1,
                    borderColor: 'divider',
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: 'error.main',
                  }}
                >
                  <PdfIcon />
                  <Typography variant="caption">PDF</Typography>
                </Box>
              ) : (
                <Box
                  component="img"
                  src={p.dataUrl}
                  alt=""
                  sx={{
                    width: 64,
                    height: 64,
                    objectFit: 'cover',
                    borderRadius: 1,
                    display: 'block',
                  }}
                />
              )}
              <IconButton
                size="small"
                aria-label={t('removePhoto')}
                onClick={() => setPhotos((prev) => prev.filter((x) => x.id !== p.id))}
                sx={{
                  position: 'absolute',
                  top: -8,
                  right: -8,
                  bgcolor: 'background.paper',
                  border: 1,
                  borderColor: 'divider',
                  p: 0.25,
                  '&:hover': { bgcolor: 'background.paper' },
                }}
              >
                <CloseIcon sx={{ fontSize: 14 }} />
              </IconButton>
            </Box>
          ))}
        </Box>
      )}
      <input
        ref={quickFileRef}
        type="file"
        accept="image/*,application/pdf"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) void sendFiles(files);
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,application/pdf"
        multiple
        hidden
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length) void addPhotos(files);
        }}
      />
      {mic !== 'idle' && (
        <Box
          role="status"
          aria-live="polite"
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            px: 1.5,
            pt: 1.5,
            color: 'text.secondary',
          }}
        >
          {mic === 'recording' ? (
            <>
              <Box
                sx={{
                  width: 10,
                  height: 10,
                  borderRadius: '50%',
                  bgcolor: 'error.main',
                  flexShrink: 0,
                  animation: 'mikoPulse 1.2s ease-in-out infinite',
                  '@keyframes mikoPulse': { '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.25 } },
                }}
              />
              <Typography variant="body2" sx={{ flexGrow: 1 }}>
                {t('listening', { time: formatMicTime(micSeconds) })}
              </Typography>
              <Typography variant="caption">{t('micHint')}</Typography>
            </>
          ) : (
            <>
              <CircularProgress size={14} />
              <Typography variant="body2">{t('transcribing')}</Typography>
            </>
          )}
        </Box>
      )}
      <Box
        sx={{
          display: 'flex',
          gap: 0.5,
          alignItems: 'flex-end',
          p: 1.5,
          borderTop: photos.length || mic !== 'idle' ? 0 : 1,
          borderColor: 'divider',
        }}
      >
        <TextField
          fullWidth
          multiline
          maxRows={4}
          size="small"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={t('placeholder')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(input);
            }
          }}
          inputProps={{ maxLength: 4000, readOnly: mic !== 'idle' }}
        />
        <Tooltip title={t('attach')}>
          <span>
            <IconButton
              onClick={() => fileInputRef.current?.click()}
              disabled={busy || photos.length >= MAX_PHOTOS}
              aria-label={t('attach')}
            >
              <AttachIcon />
            </IconButton>
          </span>
        </Tooltip>
        <CameraCapture
          onCapture={(file) => void addPhotos([file])}
          disabled={busy || photos.length >= MAX_PHOTOS}
          size="medium"
          zIndex={CAMERA_Z}
        />
        {micSupported() && (
          <Tooltip title={mic === 'recording' ? t('micStop') : t('mic')}>
            <span>
              <IconButton
                color={mic === 'recording' ? 'error' : 'default'}
                onClick={mic === 'recording' ? stopRecording : () => void startRecording()}
                disabled={busy || mic === 'transcribing'}
                aria-label={mic === 'recording' ? t('micStop') : t('mic')}
              >
                {mic === 'recording' ? (
                  <MicOffIcon />
                ) : mic === 'transcribing' ? (
                  <CircularProgress size={20} />
                ) : (
                  <MicIcon />
                )}
              </IconButton>
            </span>
          </Tooltip>
        )}
        <Tooltip title={t('send')}>
          <span>
            <IconButton
              color="primary"
              onClick={() => void send(input)}
              disabled={busy || mic !== 'idle' || (!input.trim() && photos.length === 0)}
              aria-label={t('send')}
            >
              <SendIcon />
            </IconButton>
          </span>
        </Tooltip>
      </Box>
      <MikoActivityDialog open={activityOpen} onClose={() => setActivityOpen(false)} />
    </Drawer>
    </>
  );
}
