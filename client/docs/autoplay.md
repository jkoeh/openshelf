# Reader chapter playback

A finished section advances to the next section in the selected build's
manifest order. The last section leaves playback stopped. The reader accepts
finish and ready events only for the active audio source. Selecting another
chapter cancels pending work on the previous selection and carries the latest
playback intent forward, including while a chapter is loading. A selection
made while paused stays paused. An initial route seek or autoplay request
applies to the starting chapter. A restored uploaded reader still requires
the existing session gate and follows its existing autoplay policy.

Load the current book manifest fresh on entry. Pin the section text and audio
to the same rendition and build, including for an explicitly selected older
build. Fetch the section before attaching its audio. For uploaded books keep
the existing access checks, request credentials, no-store policy and page
lifecycle cleanup. An authorization failure clears the protected reader.

Book, build and section requests allow three attempts on network errors,
timeouts, HTTP 408, 429, and server errors. Each request has ten seconds to
complete, with delays of 350 ms and one second before the next attempt. Section
retries bypass the browser cache. Navigating away, choosing another chapter,
or losing account access aborts obsolete section requests and their retries.
When a section request fails after recovery, the chapter remains selected and
the reader offers **Retry chapter**. A successful retry restores the pending
playback intent.

On web, reuse one HTML audio element for the authorized reader view. It
reports actual readiness, media errors, playback and completion events. Each
animation frame reads its live clock for highlighting, independent of
browser timeupdate frequency. Keep the native timestamp input for Expo Audio.
Each source change resets playback status. Native playback uses Expo Audio and
accepts status updates only from the current player. Apply the playback rate
and initial seek before starting the active source. Media load errors,
readiness timeouts and stalled browser play requests use the same attempt
limits and delays as section fetches.
A media retry reloads the same pinned chapter with a fresh URL and retains
the playback intent and reached position. After exhaustion, the reader offers
**Retry audio** without removing the chapter text. A browser autoplay policy
rejection displays **Press Play to continue listening.** and waits for the
user to activate Play.
