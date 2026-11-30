declare module "fastnoise-lite" {
  export default class FastNoiseLite {
    constructor(seed?: number);
    static NoiseType: Readonly<Record<"OpenSimplex2" | "OpenSimplex2S" | "Cellular" | "Perlin" | "ValueCubic" | "Value", string>>;
    static FractalType: Readonly<Record<"None" | "FBm" | "Ridged" | "PingPong" | "DomainWarpProgressive" | "DomainWarpIndependent", string>>;
    SetSeed(seed: number): void;
    SetFrequency(f: number): void;
    SetNoiseType(t: string): void;
    SetFractalType(t: string): void;
    SetFractalOctaves(o: number): void;
    SetFractalLacunarity(l: number): void;
    SetFractalGain(g: number): void;
    GetNoise(x: number, y: number, z?: number): number;
  }
}
