import type { Env } from './env';
import { createStore } from './storage';
import { createApp, type ExecutionContextLike } from './app';
import { LoginThrottle } from './auth';

const throttle = new LoginThrottle(10, 15 * 60 * 1000);

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContextLike): Promise<Response> {
    const app = createApp({ env, store: createStore(env), throttle });
    // ctx.waitUntil：用于把密文清单/分块的边缘缓存写入挂在请求生命周期里。
    return app(request, ctx);
  },
};
