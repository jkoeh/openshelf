# Source reading progress

The source reader saves the signed-in user's position under `source/{id}` for
a source edition or `upload/{id}` for an account upload. It records the
one-based EPUB spine section and a scroll fraction from 0 to 1. The fraction
uses the scrollable distance within that section. The position uses zero audio
time and null rendition and build values.

Load the saved position independently of text and audio job status. Once the
EPUB and progress are ready, clamp the saved section against the current spine.
Apply the clamped fraction after the selected section's viewport and content
have been measured. Account changes discard pending restoration and saves for
the previous account. Anonymous source reading has no sync request.

Only scrolling after user input, a chapter jump, or choosing another spine
section can save a position. Mounting, restoring, reflowing, and status polling
do not write progress. Section navigation records the start of the selected
section. Progress sync does not change upload access checks or create jobs.

The offline reader suite verifies section clamping, fractional restoration,
and position updates from scrolling and section navigation in Chromium.
