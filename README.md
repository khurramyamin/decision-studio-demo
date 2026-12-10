# Decision Studio: demo

A static, in-browser demo of the Decision Studio interface: describe a case, ask a question, and see answer
probabilities, a short rationale and further-testing suggestions.

This is a simulated demo. Every number, rationale and suggestion on the page comes from a small deterministic
simulation that runs in your browser (`demo-mock.js`), not from a model. Nothing you type leaves the page or is
stored: there is no server, no analytics and no external request. Only display preferences (such as the theme and
sort order) are kept, in your browser's local storage.

The sample cases are fictional and hand-written. Research prototype: not for clinical decision-making.

Files: `index.html`, `app.js`, `styles.css`, `demo-mock.js`. All paths are relative, so the folder can be served
from any static host.
