import type { NextConfig } from "next";

const config: NextConfig = {
  output: "export",
  // pool/index.html works on any static host, with no clean-URL setting.
  trailingSlash: true,
  devIndicators: false,
  agentRules: false,
};

export default config;
