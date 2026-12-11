# Decision Studio: demo

A static, in-browser demo of the Decision Studio interface: describe a case, ask a question, and see answer
probabilities, a short rationale and further-testing suggestions.

The sample questions show recorded outputs of Proprietary Decision Model v1: the probabilities, rationales and suggestions the model
produced for exactly those inputs (recorded 2026-12-11), stored in `demo-recorded.json` and replayed in your browser.
Each rationale is one of the explanations the model wrote for that question, as in the full version. The model itself
does not run here. Anything else (another case, edited options) is answered by a simple simulation in your browser,
not by a model, and is labelled as simulated.

Nothing you type leaves the page or is stored: there is no server, no analytics and no external request (the page
only reads its own files). Only display preferences (such as the theme and sort order) are kept, in your browser's
local storage.

The sample questions come from published medical question sets (credits below). Research prototype: not for
clinical decision-making.

Files: `index.html`, `app.js`, `styles.css`, `demo-mock.js`, `demo-recorded.json`. All paths are relative, so the
folder can be served from any static host.

Sample questions are from MetaMedQA (Griot M et al., Nature Communications 2025; CC BY 4.0; built on MedQA, Jin D et al. 2020, MIT License) and PubMedQA (Jin Q et al., EMNLP 2019; MIT License). For this page each question was split into a case and a question, stray formatting characters were removed, the option 'None of the above' is shown as 'None of the listed options' and one misspelled drug name ('Nadalol') is corrected to 'Nadolol'; the text is otherwise unchanged.
