import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import "./App.css";

type Language = "de" | "en" | "pt";

const LANGUAGES: Language[] = ["de", "en", "pt"];
const LANGUAGE_META: Record<
  Language,
  { label: string; panelClass: string; ariaLabel: string }
> = {
  de: {
    label: "Deutsch",
    panelClass: "german-panel",
    ariaLabel: "Deutsche Live-Untertitel",
  },
  en: {
    label: "English",
    panelClass: "english-panel",
    ariaLabel: "English live captions",
  },
  pt: {
    label: "Português",
    panelClass: "portuguese-panel",
    ariaLabel: "Legendas ao vivo em português",
  },
};

type Caption = {
  id: number;
  createdAt: number;
  sourceLanguage: Language;
  sourceText: string;
  translations: Partial<Record<Language, string>>;
};

type BackendHealth = {
  ok: boolean;
  transcriptionConfigured: boolean;
  translationConfigured: boolean;
};

type LiveStreamMessage =
  | { type: "ready" }
  | { type: "interim"; transcript: string; sourceLanguage: Language }
  | {
      type: "final";
      transcript: string;
      translations: Partial<Record<Language, string>>;
      sourceLanguage: Language;
    }
  | { type: "error"; message: string };

type CaptionPayload = {
  sourceLanguage: Language;
  sourceText: string;
  translations: Partial<Record<Language, string>>;
};

const CAPTION_LIFETIME_MS = 12_500;
const CHAR_STAGGER_MS = 18;
const CAPTION_ROW_GAP_PX = 6;
const CAPTION_ROW_MOVE_MS = 280;
const CAPTION_DRIFT_DISTANCE_RATIO = 0.55;
const CHUNK_MS = 1_000;

type CaptionWord = {
  word: string;
  createdAt: number;
  captionId: number;
  wordIndex: number;
};

type CaptionSegment = {
  id: string;
  captionId: number;
  text: string;
};

type CaptionBlock = {
  id: string;
  createdAt: number;
  segments: CaptionSegment[];
};

function App() {
  const [sourceLanguage, setSourceLanguage] = useState<Language>("de");
  const [captions, setCaptions] = useState<Caption[]>([]);
  const [status, setStatus] = useState("Bereit");
  const [isRecording, setIsRecording] = useState(false);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [backendHealth, setBackendHealth] = useState<BackendHealth | null>(
    null,
  );
  const [now, setNow] = useState(() => Date.now());

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const liveSocketRef = useRef<WebSocket | null>(null);
  const shouldRecordRef = useRef(false);
  const captionIdRef = useRef(1);

  const backendReady = useMemo(
    () =>
      Boolean(
        backendHealth?.ok &&
        backendHealth.transcriptionConfigured &&
        backendHealth.translationConfigured,
      ),
    [backendHealth],
  );
  const displayLanguages = LANGUAGES.filter(
    (language) => language !== sourceLanguage,
  );

  useEffect(() => {
    const timerId = window.setInterval(() => setNow(Date.now()), 100);
    return () => window.clearInterval(timerId);
  }, []);

  useEffect(() => {
    void fetch("/api/health")
      .then((response) => response.json() as Promise<BackendHealth>)
      .then((health) => setBackendHealth(health))
      .catch(() =>
        setBackendHealth({
          ok: false,
          transcriptionConfigured: false,
          translationConfigured: false,
        }),
      );
  }, []);

  useEffect(
    () => () => {
      shouldRecordRef.current = false;
      mediaRecorderRef.current?.stop();
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
      liveSocketRef.current?.close();
    },
    [],
  );

  const clearSession = () => {
    setCaptions([]);
    setStatus("Bereit");
  };

  const addCaption = (payload: CaptionPayload) => {
    if (!payload.sourceText.trim()) return;

    const caption: Caption = {
      id: captionIdRef.current++,
      createdAt: Date.now(),
      sourceLanguage: payload.sourceLanguage,
      sourceText: payload.sourceText,
      translations: payload.translations,
    };

    // Old captions remain as invisible layout anchors. Removing an arbitrary
    // number of entries here changes every following row's coordinate system
    // while it is still on screen, which makes the text jump under fast input.
    setCaptions((currentCaptions) => [...currentCaptions, caption]);
  };

  const sendChunkForTranscription = (chunk: Blob) => {
    if (!chunk.size) return;
    const liveSocket = liveSocketRef.current;
    if (!liveSocket || liveSocket.readyState !== WebSocket.OPEN) return;

    liveSocket.send(chunk);
  };

  const stopRecording = () => {
    shouldRecordRef.current = false;
    mediaRecorderRef.current?.stop();
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    liveSocketRef.current?.close();
    mediaRecorderRef.current = null;
    mediaStreamRef.current = null;
    liveSocketRef.current = null;
    setIsRecording(false);
    setStatus("Bereit");
  };

  const startRecording = async () => {
    if (!backendReady) {
      setStatus("API-Schlüssel fehlen");
      return;
    }

    clearSession();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeTypes = ["audio/webm;codecs=opus", "audio/webm"];
      const preferredMimeType = mimeTypes.find((mimeType) =>
        MediaRecorder.isTypeSupported(mimeType),
      );
      const recorder = new MediaRecorder(
        stream,
        preferredMimeType ? { mimeType: preferredMimeType } : undefined,
      );
      const liveSocket = new WebSocket(
        `${window.location.origin.replace(/^http/, "ws")}/api/live?source=${sourceLanguage}`,
      );
      liveSocket.binaryType = "arraybuffer";
      shouldRecordRef.current = true;
      liveSocketRef.current = liveSocket;

      liveSocket.onopen = () => {
        if (!shouldRecordRef.current) {
          liveSocket.close();
          return;
        }

        mediaStreamRef.current = stream;
        mediaRecorderRef.current = recorder;

        recorder.ondataavailable = (event) =>
          sendChunkForTranscription(event.data);
        recorder.onerror = () => {
          setStatus("Mikrofonfehler");
          stopRecording();
        };
        recorder.onstop = () => {
          if (shouldRecordRef.current) return;
          setIsRecording(false);
        };

        recorder.start(CHUNK_MS);
        setIsRecording(true);
        setStatus("Hört zu");
      };

      liveSocket.onmessage = (event) => {
        let payload: LiveStreamMessage | null = null;
        try {
          payload = JSON.parse(String(event.data)) as LiveStreamMessage;
        } catch {
          return;
        }

        if (!payload) return;

        if (payload.type === "ready") {
          setStatus("Hört zu");
          return;
        }

        if (payload.type === "interim") {
          setStatus("Hört zu");
          return;
        }

        if (payload.type === "final") {
          addCaption({
            sourceLanguage: payload.sourceLanguage,
            sourceText: payload.transcript,
            translations: payload.translations,
          });
          setStatus("Live");
          return;
        }

        if (payload.type === "error") {
          setStatus(
            payload.message.includes("DEEPGRAM")
              ? "API-Schlüssel fehlen"
              : "Backend nicht erreichbar",
          );
          stopRecording();
        }
      };

      liveSocket.onerror = () => {
        setStatus("Backend nicht erreichbar");
        stopRecording();
      };

      liveSocket.onclose = () => {
        if (shouldRecordRef.current) {
          setStatus("Live-Stream beendet");
          stopRecording();
        }
      };
    } catch {
      setStatus("Mikrofon nicht verfügbar");
      stopRecording();
    }
  };

  const insertDemoCaption = () => {
    // generate random length text between 3 and 15 words. that are between 3-7 characters reach
    const demoText =
      Array.from({ length: Math.floor(Math.random() * 12) + 3 }, () =>
        Math.random()
          .toString(36)
          .substring(2, Math.floor(Math.random() * 5) + 3),
      ).join(" ") + ".";
    const translations = Object.fromEntries(
      displayLanguages.map((language) => [language, demoText]),
    ) as Partial<Record<Language, string>>;

    addCaption({
      sourceLanguage,
      sourceText: demoText,
      translations,
    });
    setStatus("Demo hinzugefügt");
  };

  return (
    <main className="caption-screen">
      <button
        className="control-toggle"
        type="button"
        onClick={() => setControlsOpen((open) => !open)}
        aria-expanded={controlsOpen}
        aria-controls="caption-controls"
      >
        Steuerung
      </button>

      {displayLanguages.map((language) => {
        const languageMeta = LANGUAGE_META[language];
        return (
          <section
            className={`language-panel ${languageMeta.panelClass}`}
            aria-label={languageMeta.ariaLabel}
            key={language}
          >
            <p className="language-label">{languageMeta.label}</p>
            <CaptionColumn
              captions={captions}
              panelLanguage={language}
              now={now}
            />
          </section>
        );
      })}

      {controlsOpen && (
        <aside className="controls" id="caption-controls">
          <div className="control-heading">
            <span
              className={`live-indicator ${isRecording ? "is-active" : ""}`}
              aria-hidden="true"
            />
            <span>{status}</span>
          </div>

          <label>
            Gesprochene Sprache
            <select
              value={sourceLanguage}
              onChange={(event) => {
                setSourceLanguage(event.target.value as Language);
                clearSession();
              }}
              disabled={isRecording}
            >
              <option value="de">Deutsch</option>
              <option value="en">English</option>
              <option value="pt">Português</option>
            </select>
          </label>

          <button
            className="listen-button"
            type="button"
            onClick={isRecording ? stopRecording : startRecording}
          >
            {isRecording ? "Aufnahme stoppen" : "Mikrofon starten"}
          </button>

          <button
            className="demo-button"
            type="button"
            onClick={insertDemoCaption}
          >
            Demo einblenden
          </button>

          <p className="controls-footnote">
            {backendReady
              ? "Backend ist verbunden. Transkription läuft über Deepgram, Übersetzung über DeepL."
              : "Für echte Transkription und Übersetzung brauchst du Deepgram und DeepL API-Schlüssel."}
          </p>
        </aside>
      )}
    </main>
  );
}

function CaptionColumn({
  captions,
  panelLanguage,
  now,
}: {
  captions: Caption[];
  panelLanguage: Language;
  now: number;
}) {
  const stackRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [availableWidth, setAvailableWidth] = useState(0);
  const [availableHeight, setAvailableHeight] = useState(0);
  const [lineHeight, setLineHeight] = useState(0);
  const [font, setFont] = useState("");
  const trackOffsetRef = useRef(0);
  const trackTransitionDurationRef = useRef(0);
  const previousVisibleRowCountRef = useRef(0);

  useLayoutEffect(() => {
    const updateMeasurements = () => {
      setAvailableWidth(stackRef.current?.clientWidth ?? 0);
      setAvailableHeight(stackRef.current?.clientHeight ?? 0);
      const styles = measureRef.current
        ? getComputedStyle(measureRef.current)
        : null;
      setFont(styles?.font ?? "");
      setLineHeight(Number.parseFloat(styles?.lineHeight ?? "0"));
    };

    updateMeasurements();
    const observer = new ResizeObserver(updateMeasurements);
    if (stackRef.current) observer.observe(stackRef.current);

    return () => observer.disconnect();
  }, []);

  const rows = useMemo(
    () => buildCaptionBlocks(captions, panelLanguage, availableWidth, font),
    [availableWidth, captions, font, panelLanguage],
  );
  const visibleRows = rows.filter(
    (row) => now - row.createdAt < CAPTION_LIFETIME_MS,
  );
  const newestCaptionId = captions.at(-1)?.id;
  const rowHeight = lineHeight + CAPTION_ROW_GAP_PX;
  const rowLayout = useMemo(
    () => layoutCaptionRows(rows, availableHeight, rowHeight),
    [availableHeight, rowHeight, rows],
  );
  const hadVisibleRows = previousVisibleRowCountRef.current > 0;
  const previousTrackOffset = trackOffsetRef.current;
  let trackOffset = previousTrackOffset;
  let trackTransitionDuration = trackTransitionDurationRef.current;

  if (!visibleRows.length) {
    trackOffset = 0;
    trackTransitionDuration = 0;
  } else if (!hadVisibleRows) {
    trackOffset = rowLayout.offset;
    trackTransitionDuration = 0;
  } else if (rowLayout.offset > previousTrackOffset) {
    trackOffset = rowLayout.offset;
    trackTransitionDuration = CAPTION_ROW_MOVE_MS;
  }

  trackOffsetRef.current = trackOffset;
  trackTransitionDurationRef.current = trackTransitionDuration;

  useLayoutEffect(() => {
    previousVisibleRowCountRef.current = visibleRows.length;
  }, [visibleRows.length]);

  return (
    <div className="caption-stack" aria-live="polite" ref={stackRef}>
      <span className="caption-measure" ref={measureRef} aria-hidden="true" />
      {availableWidth > 0 && availableHeight > 0 && lineHeight > 0 && font && (
        <div
          className="caption-track"
          style={{
            transform: `translate3d(0, ${-trackOffset}px, 0)`,
            transitionDuration: `${trackTransitionDuration}ms`,
          }}
        >
          {visibleRows.map((row, index) => {
            const age = now - row.createdAt;
            const ageRatio = Math.min(
              Math.max(age / CAPTION_LIFETIME_MS, 0),
              1,
            );
            const top = rowLayout.positions.get(row.id) ?? 0;
            const opacity = ageRatio < 0.72 ? 1 : 1 - (ageRatio - 0.72) / 0.28;
            const isNewest = index === visibleRows.length - 1;

            return (
              <CaptionLine
                key={row.id}
                row={row}
                top={top}
                opacity={opacity}
                isNewest={isNewest}
                newestCaptionId={newestCaptionId}
                driftDistance={availableHeight * CAPTION_DRIFT_DISTANCE_RATIO}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function CaptionLine({
  row,
  top,
  opacity,
  isNewest,
  newestCaptionId,
  driftDistance,
}: {
  row: CaptionBlock;
  top: number;
  opacity: number;
  isNewest: boolean;
  newestCaptionId: number | undefined;
  driftDistance: number;
}) {
  const initialAge = useRef(Math.max(0, Date.now() - row.createdAt)).current;

  return (
    <article
      className={`caption-line ${isNewest ? "is-newest" : "is-settled"}`}
      style={
        {
          top: `${top}px`,
          opacity,
          animationDelay: `${-initialAge}ms`,
          "--caption-travel": `${driftDistance}px`,
        } as CSSProperties
      }
    >
      {row.segments.map((segment, segmentIndex) => (
        <Fragment key={segment.id}>
          <CaptionText
            text={segment.text}
            animate={segment.captionId === newestCaptionId}
          />
          {segmentIndex < row.segments.length - 1 ? " " : null}
        </Fragment>
      ))}
    </article>
  );
}

function layoutCaptionRows(
  rows: CaptionBlock[],
  availableHeight: number,
  rowHeight: number,
) {
  const positions = new Map<string, number>();
  if (!availableHeight || !rowHeight) return { positions, offset: 0 };

  const startTop = Math.min(
    availableHeight - rowHeight,
    availableHeight * 0.62,
  );
  const driftDistance = availableHeight * CAPTION_DRIFT_DISTANCE_RATIO;
  let offset = 0;
  let previousRow: CaptionBlock | undefined;
  let previousTop = startTop;

  for (let rowIndex = 0; rowIndex < rows.length; ) {
    const createdAt = rows[rowIndex].createdAt;
    const chunkRows: CaptionBlock[] = [];

    while (rowIndex < rows.length && rows[rowIndex].createdAt === createdAt) {
      chunkRows.push(rows[rowIndex]);
      rowIndex += 1;
    }

    if (
      !previousRow ||
      createdAt - previousRow.createdAt >= CAPTION_LIFETIME_MS
    ) {
      offset = 0;
      previousTop = startTop;
    } else {
      const elapsedSincePrevious = createdAt - previousRow.createdAt;
      previousTop +=
        rowHeight -
        (elapsedSincePrevious / CAPTION_LIFETIME_MS) * driftDistance;
    }

    chunkRows.forEach((row, chunkRowIndex) => {
      const top = previousTop + chunkRowIndex * rowHeight;
      positions.set(row.id, top);
    });

    const finalTop = previousTop + (chunkRows.length - 1) * rowHeight;
    const overflow = Math.max(
      0,
      finalTop + rowHeight - offset - availableHeight,
    );
    offset += overflow;
    previousRow = chunkRows.at(-1);
    previousTop = finalTop;
  }

  return { positions, offset };
}

function buildCaptionBlocks(
  captions: Caption[],
  panelLanguage: Language,
  availableWidth: number,
  font: string,
) {
  const words: CaptionWord[] = captions.flatMap((caption) => {
    const text = caption.translations[panelLanguage] ?? "";

    return text
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((word, wordIndex) => ({
        word,
        createdAt: caption.createdAt,
        captionId: caption.id,
        wordIndex,
      }));
  });

  if (!availableWidth || !font) return [];

  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return [];
  context.font = font;

  const blocks: CaptionBlock[] = [];
  let blockWords: typeof words = [];

  const finishBlock = () => {
    if (!blockWords.length) return;
    const rowId = `${blockWords[0].captionId}-${blockWords[0].wordIndex}`;
    blocks.push({
      id: rowId,
      createdAt: blockWords[0].createdAt,
      segments: buildCaptionSegments(blockWords, rowId),
    });
    blockWords = [];
  };

  for (const word of words) {
    const candidate = [...blockWords, word].map(({ word }) => word).join(" ");
    if (
      blockWords.length &&
      context.measureText(candidate).width > availableWidth
    ) {
      finishBlock();
    }
    blockWords.push(word);
  }

  finishBlock();
  return blocks;
}

function buildCaptionSegments(words: CaptionWord[], rowId: string) {
  const segments: CaptionSegment[] = [];

  for (const word of words) {
    const previousSegment = segments.at(-1);
    if (previousSegment?.captionId === word.captionId) {
      previousSegment.text += ` ${word.word}`;
      continue;
    }

    segments.push({
      id: `${rowId}-${word.captionId}`,
      captionId: word.captionId,
      text: word.word,
    });
  }

  return segments;
}

function CaptionText({ text, animate }: { text: string; animate: boolean }) {
  const normalizedText = text.trim().replace(/\s+/g, " ");
  const words = normalizedText.split(" ").filter(Boolean);
  const characters = Array.from(normalizedText);
  const [visibleCharacterCount, setVisibleCharacterCount] = useState(0);

  useEffect(() => {
    if (!animate) return;

    let characterIndex = 0;
    setVisibleCharacterCount(0);

    const timerId = window.setInterval(() => {
      characterIndex += 1;
      setVisibleCharacterCount(Math.min(characterIndex, characters.length));

      if (characterIndex >= characters.length) {
        window.clearInterval(timerId);
      }
    }, CHAR_STAGGER_MS);

    return () => window.clearInterval(timerId);
  }, [animate, characters.length, normalizedText]);

  return (
    <span
      className={`caption-text ${animate ? "is-animated" : ""}`}
      aria-label={text}
    >
      {words.map((word, wordIndex) => {
        const priorCharacterCount =
          words.slice(0, wordIndex).join(" ").length + (wordIndex > 0 ? 1 : 0);

        return (
          <Fragment key={`${word}-${wordIndex}`}>
            <span className="caption-word">
              {Array.from(word).map((character, characterIndex) => {
                const absoluteIndex = priorCharacterCount + characterIndex;

                return (
                  <span
                    aria-hidden="true"
                    className={`caption-char ${!animate || absoluteIndex < visibleCharacterCount ? "is-visible" : ""}`}
                    key={`${character}-${characterIndex}`}
                  >
                    {character}
                  </span>
                );
              })}
            </span>
            {wordIndex < words.length - 1 ? " " : null}
          </Fragment>
        );
      })}
    </span>
  );
}

export default App;
