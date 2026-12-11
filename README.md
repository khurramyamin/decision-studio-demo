# Decision Studio: demo

A static, in-browser demo of the Decision Studio interface: describe a case, ask a question, and see answer
probabilities, a short rationale and further-testing suggestions.

The sample questions show recorded outputs of Proprietary Decision Model v1: the probabilities, rationales and suggestions the model
produced for exactly those inputs and settings (answer-probability readout, thinking off; recorded 2026-12-10), stored in
`demo-recorded.json` and replayed in your browser. Option orders: averaged for multiple-choice questions (each cyclic rotation of the options is scored and the probabilities are averaged); yes / no questions keep the given order, and in an open differential 'Something else' stays last. Each rationale is one sampled draw, as on
the live page. The model itself does not run here. Anything else (another case,
edited options, other settings) is answered by a small deterministic simulation in your browser (`demo-mock.js`), not
by a model, and is labelled as simulated.

Nothing you type leaves the page or is stored: there is no server, no analytics and no external request (the page
only reads its own files). Only display preferences (such as the theme and sort order) are kept, in your browser's
local storage.

The sample questions come from published medical question sets (credits below). Research prototype: not for
clinical decision-making.

Files: `index.html`, `app.js`, `styles.css`, `demo-mock.js`, `demo-recorded.json`. All paths are relative, so the
folder can be served from any static host.

Sample questions are from MetaMedQA (Griot M et al., Nature Communications 2025; CC BY 4.0; built on MedQA, Jin D et al. 2020, MIT License) and PubMedQA (Jin Q et al., EMNLP 2019; MIT License). For this page each question was split into a case and a question and stray formatting characters were removed; the text is otherwise unchanged.
