import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const devProxyHeaders = {
	"x-rex-graph-dev": "1",
};

export default defineConfig({
	plugins: [react()],
	build: {
		outDir: "dist/ui",
		emptyOutDir: false,
	},
	server: {
		proxy: {
			"/api": {
				target: "http://127.0.0.1:7780",
				headers: devProxyHeaders,
			},
			"/mcp": {
				target: "http://127.0.0.1:7780",
				headers: devProxyHeaders,
			},
		},
	},
});
