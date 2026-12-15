"""Local txt2img worker for Nova agent. Needs torch+diffusers+CUDA. Not a stub: fails if stack missing."""
import argparse
import json
import sys
from pathlib import Path

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--prompt', required=True)
    parser.add_argument('--out', required=True)
    parser.add_argument('--width', type=int, default=512)
    parser.add_argument('--height', type=int, default=512)
    parser.add_argument('--steps', type=int, default=4)
    parser.add_argument('--offload', action='store_true', help='Keep some weights in RAM if VRAM is tight')
    args = parser.parse_args()
    try:
        import torch
        from diffusers import AutoPipelineForText2Image
    except ImportError as error:
        print(json.dumps({
            'ok': False,
            'error': f'Нет PyTorch/diffusers: {error}. pip install torch torchvision --index-url https://download.pytorch.org/whl/cu124 && pip install diffusers transformers accelerate safetensors',
        }))
        return 2
    if not torch.cuda.is_available():
        print(json.dumps({'ok': False, 'error': 'CUDA недоступна. Нужна GPU-сборка torch, не CPU.'}))
        return 3
    width = max(256, min(768, args.width // 8 * 8))
    height = max(256, min(768, args.height // 8 * 8))
    steps = max(1, min(8, args.steps))
    model_id = 'stabilityai/sd-turbo'
    pipe = AutoPipelineForText2Image.from_pretrained(model_id, torch_dtype=torch.float16)
    if args.offload:
        pipe.enable_model_cpu_offload()
    else:
        pipe.to('cuda')
    image = pipe(
        prompt=args.prompt[:800],
        num_inference_steps=steps,
        guidance_scale=0.0,
        width=width,
        height=height,
    ).images[0]
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    image.save(out)
    print(json.dumps({'ok': True, 'path': str(out), 'width': width, 'height': height, 'model': model_id}))
    return 0

if __name__ == '__main__':
    sys.exit(main())
