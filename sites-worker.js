// Static asset worker for the ClauseGuard AI frontend on Freebuff Sites.
export default {
  async fetch(request, env) {
    return env.ASSETS.fetch(request);
  },
};
