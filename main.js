// Everything on the page that needs compiling, in the order it has to run.
// index.html loads the compiled result, app.js, so after changing this file or a .jsx file:
//   npm install      (once)
//   npm run build
// poems.js, silk.js and styles.css are used as they are.
window.React = require("react");
window.ReactDOM = require("react-dom/client");

require("./tweaks-panel.jsx");
require("./ambient.jsx");
require("./mixer.jsx");
require("./hero.jsx");
require("./gallery.jsx");
require("./modal.jsx");
require("./app.jsx");
