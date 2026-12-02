"use client";

import Image from "next/image";

export function Brand() {
  return <div className="sd-brand"><ToyotaEmblem/><span>NIPPON TOYOTA</span></div>;
}

export function ToyotaEmblem() {
  return <Image className="sd-toyota-emblem" src="/images/nippon-toyota-logo.png" width={369} height={253} alt="" aria-hidden="true"/>;
}
