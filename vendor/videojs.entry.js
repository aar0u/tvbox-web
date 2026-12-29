// The Video.js elements that public/ext-player.js uses. To rebuild public/videojs.min.js, in an empty directory:
//   npm init -y && npm i @videojs/html@10.10.0 esbuild@0.28.2 && cp <repo>/vendor/videojs.entry.js .
//   npx esbuild videojs.entry.js --bundle --format=iife --minify --legal-comments=none \
//     --banner:js='/*! Video.js 10.10.0 | Apache-2.0 | github.com/videojs/video.js | licenses in videojs.LICENSE.txt | built from vendor/videojs.entry.js */' --outfile=videojs.min.js
// public/videojs.LICENSE.txt holds the licenses of the bundled packages: @videojs/* and @lit/context.
import { registerI18n } from '@videojs/core/i18n';
import chinese from '@videojs/html/i18n/locales/zh-CN';
import '@videojs/html/video/player';
import '@videojs/html/ui/container';
import '@videojs/html/ui/buffering-indicator';
import '@videojs/html/ui/play-button';
import '@videojs/html/ui/mute-button';
import '@videojs/html/ui/volume-slider';
import '@videojs/html/ui/time-slider';
import '@videojs/html/ui/slider-track';
import '@videojs/html/ui/slider-buffer';
import '@videojs/html/ui/slider-fill';
import '@videojs/html/ui/slider-thumb';
import '@videojs/html/ui/slider-preview';
import '@videojs/html/ui/slider-value';
import '@videojs/html/ui/time';
import '@videojs/html/ui/menu';
import '@videojs/html/ui/menu-content';
import '@videojs/html/ui/menu-item';
import '@videojs/html/ui/menu-radio-item';
import '@videojs/html/ui/playback-rate-radio-group';
import '@videojs/html/ui/audio-track-radio-group';
import '@videojs/html/ui/captions-radio-group';

// The <media-i18n> element would add every language to the bundle, so Chinese replaces the default English labels.
registerI18n('en', chinese);
