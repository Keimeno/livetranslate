# LiveTranslate

<p align="center">
  <img src="app.png" alt="LiveTranslate — multilingual live caption screen with German, English, and Portuguese panels" width="100%" />
</p>

<p align="center">
  A 16:9 caption screen for live talks — speak in one language, read translations in the other two.
</p>

The speaker uses German, English, or Portuguese. The two panels show live translations in the other languages. Browser mic capture feeds a Node backend; Deepgram transcribes speech and DeepL translates each finalized line.

## How It Works

The client records microphone audio in short WebM chunks and streams them over a browser websocket to `GET /api/live` on the backend. The backend opens a live Deepgram websocket, forwards the audio stream, translates each finalized transcript into the two non-source languages with DeepL, and sends caption events back to the browser. The UI builds the newest caption word by word, moves captions upward at a constant pace, and fades them out once they are too high.

There is no browser `SpeechRecognition` dependency anymore. You do need API tokens for the backend:

- `DEEPGRAM_API_KEY` for transcription
- `DEEPL_API_KEY` for translation
- optional `DEEPL_API_BASE_URL` if you want to switch between free and pro DeepL endpoints

## Run Locally

```sh
npm install
npm run dev
```

`npm run dev` starts the custom Node server that serves the app and the API routes together.

## API Routes

`GET /api/health`

Returns whether transcription and translation are configured.

`GET /api/live?source=de|en|pt` via websocket upgrade

Accepts a live browser audio stream and returns caption events:

```json
{
  "type": "final",
  "transcript": "Guten Abend zusammen",
  "sourceLanguage": "de",
  "translations": {
    "en": "Good evening everyone",
    "pt": "Boa noite a todos"
  }
}
```

`POST /api/transcribe?source=de|en|pt`

Kept as a fallback HTTP route, but the app no longer relies on it for live captions.

`POST /api/translate`

Accepts JSON with `text`, `source`, and optional `target` (`de`, `en`, or `pt`) for direct translation calls.

## Deploy with Docker / Coolify

Build and run locally:

```sh
docker build -t livetranslate .
docker run --rm -p 3000:3000 \
  -e DEEPGRAM_API_KEY=your_key \
  -e DEEPL_API_KEY=your_key \
  livetranslate
```

In Coolify, create a new application from this repository and use the Dockerfile build pack. Set environment variables:

- `DEEPGRAM_API_KEY`
- `DEEPL_API_KEY`
- optional `DEEPL_API_BASE_URL` (defaults to DeepL free API)
- optional `PORT` (defaults to `3000` in the container)

The container listens on `0.0.0.0`. Expose the same port you configure in Coolify.

The site is marked non-indexable via `robots.txt`, HTML meta tags, and `X-Robots-Tag` response headers.

## API Choice

For transcription, Deepgram is the best fit here because it supports low-latency speech recognition, works well with streamed audio chunks, and has straightforward REST and live-streaming APIs. For translation, DeepL is used for German, English, and Portuguese because the API is simple, fast, and offers the `latency_optimized` model option.

If you want the lowest end-to-end latency later, you can replace the chunked transcription path with a true Deepgram live WebSocket stream from the backend. The current implementation is already production-shaped, but the live stream version will reduce delay between spoken words and caption updates.
