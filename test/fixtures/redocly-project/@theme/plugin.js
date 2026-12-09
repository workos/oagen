// The plugin of a Redocly project. Redocly loads `@theme/plugin.js` from the
// working directory of the process when it builds a config.
export default function projectPlugin() {
  return { id: 'project' };
}
