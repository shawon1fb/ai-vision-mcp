/**
 * Main MCP Server implementation
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ConfigService } from './services/ConfigService.js';
import { FileService } from './services/FileService.js';
import { VisionProviderFactory } from './providers/factory/ProviderFactory.js';
import {
  analyze_image,
  compare_images,
  analyze_video,
  detect_objects_in_image,
  audit_design,
} from './tools/index.js';
import { VisionError } from './types/Errors.js';

import { LoggerService } from './services/LoggerService.js';

const logger = LoggerService.getInstance('ai-vision-mcp');

// Global: initialize providers once at startup
try {
  VisionProviderFactory.initializeDefaultProviders();
  void logger.info({ msg: 'Providers initialized successfully' }, 'server');
} catch (error) {
  void logger.error(
    { msg: 'Failed to initialize providers', error: String(error) },
    'server'
  );
  throw error;
}

// Global exception handlers (kept global — not per-connection)
process.on('uncaughtException', error => {
  void logger.error(
    { msg: 'Uncaught exception', error: String(error), stack: error.stack },
    'server'
  );
});

process.on('unhandledRejection', reason => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  void logger.error(
    { msg: 'Unhandled rejection', error: error.message, stack: error.stack },
    'server'
  );
});

function getServices() {
  try {
    const configService = ConfigService.getInstance();
    const config = configService.getConfig();

    const availableProviders = VisionProviderFactory.getSupportedProviders();
    if (availableProviders.length === 0) {
      throw new Error(
        'No providers registered. VisionProviderFactory.initializeDefaultProviders() may have failed.'
      );
    }

    const imageProvider = VisionProviderFactory.createProviderWithValidation(
      config,
      'image'
    );
    const videoProvider = VisionProviderFactory.createProviderWithValidation(
      config,
      'video'
    );
    const imageFileService = new FileService(
      configService,
      'image',
      imageProvider as any
    );
    const videoFileService = new FileService(
      configService,
      'video',
      videoProvider as any
    );

    return {
      config,
      configService,
      imageProvider,
      videoProvider,
      imageFileService,
      videoFileService,
    };
  } catch (error) {
    void logger.error(
      { msg: 'Failed to initialize services', error: String(error) },
      'server'
    );
    throw error;
  }
}

export async function runMcpServer(): Promise<void> {
  // Fresh server instance per connection — prevents "Already connected" crash
  const server = new McpServer(
    {
      name: 'ai-vision-mcp',
      version: '0.0.9',
    },
    {
      capabilities: { logging: {} },
    }
  );

  logger.attachServer(server);

  // Register analyze_image tool
  server.registerTool<any, any>(
    'analyze_image',
    {
      title: 'Analyze Image',
      description:
        'Analyze an image using AI vision models. Supports URLs, base64 data, and local file paths.',
      inputSchema: z.object({
        imageSource: z
          .string()
          .describe(
            'Image source - can be a URL, base64 data (data:image/...), or local file path'
          ),
        prompt: z
          .string()
          .describe(
            'The prompt describing how you want to compare the images. If the task is **front-end or UI comparison**, the prompt you provide must be: "Compare the given screenshots and describe differences in layout structure, component arrangement, color scheme, typography, and visual hierarchy. Pay attention to common sections such as the navbar, header, footer, and main content areas to identify style or layout inconsistencies." + your additional requirements. \\ For **other tasks**, the prompt you provide must clearly describe what to compare, identify, or analyze between the images.'
          ),
        mode: z
          .enum(['general', 'palette', 'hierarchy', 'components'])
          .optional()
          .describe(
            'Analysis mode: general (default), palette (extract design tokens), hierarchy (analyze visual hierarchy), components (catalog UI components)'
          ),
        options: z
          .object({
            temperature: z
              .number()
              .min(0)
              .max(2)
              .optional()
              .describe(
                'Controls randomness in the response (0.0 = deterministic, 2.0 = very random)'
              ),
            topP: z
              .number()
              .min(0)
              .max(1)
              .optional()
              .describe('Nucleus sampling parameter (0.0-1.0)'),
            topK: z
              .number()
              .int()
              .min(1)
              .max(100)
              .optional()
              .describe('Top-k sampling parameter (1-100)'),
            maxTokens: z
              .number()
              .int()
              .min(1)
              .max(8192)
              .optional()
              .describe(
                'Maximum number of tokens to generate in the response. For detailed image analysis, 1000-2000 tokens typically sufficient.'
              ),
          })
          .optional(),
      }),
    },
    async (args: any, _extra: any) => {
      const { imageSource, prompt, mode, options } = args;

      if (
        !imageSource ||
        (typeof imageSource === 'string' && imageSource.trim() === '')
      ) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: 'imageSource is required', tool: 'analyze_image' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      if (!prompt || (typeof prompt === 'string' && prompt.trim() === '')) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: 'prompt is required', tool: 'analyze_image' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      try {
        const { config, imageProvider, imageFileService } = getServices();
        const result = await analyze_image(
          { imageSource, prompt, mode, options },
          config,
          imageProvider,
          imageFileService
        );
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        void logger.error(
          { msg: 'Error executing analyze_image tool', error: String(error) },
          'tools/analyze_image'
        );
        const errorMessage = formatError(error);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: errorMessage, tool: 'analyze_image' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Register compare_images tool
  server.registerTool<any, any>(
    'compare_images',
    {
      title: 'Compare Images',
      description:
        'Compare multiple images using AI vision models. Supports URLs, base64 data, and local file paths.',
      inputSchema: z.object({
        imageSources: z
          .array(z.string())
          .min(2)
          .describe(
            'Array of image sources (URLs, base64 data, or file paths) - minimum 2 images. Maximum determined by MAX_IMAGES_FOR_COMPARISON environment variable (default: 4)'
          ),
        prompt: z
          .string()
          .describe(
            'The prompt describing how you want to compare the images. If the task is **front-end or UI consistency**, the prompt you provide must specify what to evaluate — such as layout alignment, component structure, spacing, typography, color consistency, and visual hierarchy. Pay special attention to shared sections like the **navbar**, **header**, **footer**, and **main content areas** to identify layout shifts or inconsistent styles between versions. \\ For **other tasks**, the prompt you provide must clearly describe what aspects to compare or analyze — such as visual differences, content changes, design variations, or quality degradation.'
          ),
        options: z
          .object({
            temperature: z.number().min(0).max(2).optional(),
            topP: z.number().min(0).max(1).optional(),
            topK: z.number().int().min(1).max(100).optional(),
            maxTokens: z.number().int().min(1).max(8192).optional(),
          })
          .optional(),
      }),
    },
    async (args: any, _extra: any) => {
      const { imageSources, prompt, options } = args;

      if (!Array.isArray(imageSources) || imageSources.length < 2) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: 'imageSources must be an array with at least 2 images', tool: 'compare_images' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      if (!prompt || (typeof prompt === 'string' && prompt.trim() === '')) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: 'prompt is required', tool: 'compare_images' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      try {
        const { config, imageProvider, imageFileService } = getServices();
        const maxImages = config.MAX_IMAGES_FOR_COMPARISON || 4;
        if (imageSources.length > maxImages) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  {
                    error: true,
                    message: `Maximum ${maxImages} images allowed for comparison, received ${imageSources.length}. Configure MAX_IMAGES_FOR_COMPARISON environment variable to change this limit.`,
                    tool: 'compare_images',
                  },
                  null,
                  2
                ),
              },
            ],
            isError: true,
          };
        }
        const result = await compare_images(
          { imageSources, prompt, options },
          config,
          imageProvider,
          imageFileService
        );
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        void logger.error(
          { msg: 'Error executing compare_images tool', error: String(error) },
          'tools/compare_images'
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: formatError(error), tool: 'compare_images' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Register detect_objects_in_image tool
  server.registerTool<any, any>(
    'detect_objects_in_image',
    {
      title: 'Detect Objects in Image',
      description:
        'Detect objects in an image using AI vision models and generate annotated images with bounding boxes. Supports URLs, base64 data, and local file paths. File handling: explicit filePath → exact path, otherwise → temp directory. Uses optimized default parameters for object detection.',
      inputSchema: z.object({
        imageSource: z.string().describe('Image source - can be a URL, base64 data (data:image/...), or local file path'),
        prompt: z.string().describe('Text prompt describing what to detect or recognize in the image.'),
        outputFilePath: z.string().optional().describe("Optional explicit output path for the annotated image."),
        viewportWidth: z.number().optional().describe('Optional logical viewport width (for web screenshots).'),
        viewportHeight: z.number().optional().describe('Optional logical viewport height (for web screenshots).'),
      }),
    },
    async (args: any, _extra: any) => {
      const { imageSource, prompt, outputFilePath, viewportWidth, viewportHeight } = args;
      try {
        const { config, imageProvider, imageFileService } = getServices();
        const result = await detect_objects_in_image(
          { imageSource, prompt, outputFilePath, viewportWidth, viewportHeight },
          config,
          imageProvider,
          imageFileService
        );

        if ('file' in result) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  { detections: result.detections, file: result.file, image_metadata: result.image_metadata, summary: result.summary, metadata: result.metadata },
                  null,
                  2
                ),
              },
            ],
          };
        } else if ('tempFile' in result) {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  { detections: result.detections, tempFile: result.tempFile, image_metadata: result.image_metadata, summary: result.summary, metadata: result.metadata },
                  null,
                  2
                ),
              },
            ],
          };
        } else {
          return {
            content: [
              {
                type: 'text' as const,
                text: JSON.stringify(
                  { detections: result.detections, image_metadata: result.image_metadata, summary: result.summary, metadata: result.metadata },
                  null,
                  2
                ),
              },
            ],
          };
        }
      } catch (error) {
        void logger.error(
          { msg: 'Error executing detect_objects_in_image tool', error: String(error) },
          'tools/detect_objects_in_image'
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: formatError(error), tool: 'detect_objects_in_image' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Register analyze_video tool
  server.registerTool<any, any>(
    'analyze_video',
    {
      title: 'Analyze Video',
      description: 'Analyze a video using AI vision models. Supports URLs and local file paths.',
      inputSchema: z.object({
        videoSource: z.string().describe('Video source - can be a URL or local file path'),
        prompt: z.string().describe('The prompt describing what you want to know about the video.'),
        options: z
          .object({
            temperature: z.number().min(0).max(2).optional(),
            topP: z.number().min(0).max(1).optional(),
            topK: z.number().int().min(1).max(100).optional(),
            maxTokens: z.number().int().min(1).max(8192).optional(),
            videoMetadata: z
              .object({
                startOffset: z.union([z.string(), z.number()]).optional(),
                endOffset: z.union([z.string(), z.number()]).optional(),
                fps: z.number().min(0.1).max(30).optional(),
              })
              .optional(),
          })
          .optional(),
      }),
    },
    async (args: any, _extra: any) => {
      const { videoSource, prompt, options } = args;
      try {
        const { config, videoProvider, videoFileService } = getServices();
        const result = await analyze_video(
          { videoSource, prompt, options },
          config,
          videoProvider,
          videoFileService
        );
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        void logger.error(
          { msg: 'Error executing analyze_video tool', error: String(error) },
          'tools/analyze_video'
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: formatError(error), tool: 'analyze_video' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Register audit_design tool
  server.registerTool<any, any>(
    'audit_design',
    {
      title: 'Audit Design',
      description:
        'Perform design compliance auditing with pixel-level analysis (K-means colors, Sobel edges, WCAG contrast) and the critique of Vision Language Model.',
      inputSchema: z.object({
        imageSource: z.string().describe('Image source - can be a URL, base64 data (data:image/...), or local file path'),
        prompt: z.string().optional().describe('Optional custom audit prompt to supplement the default design audit criteria'),
        options: z
          .object({
            temperature: z.number().min(0).max(2).optional(),
            topP: z.number().min(0).max(1).optional(),
            topK: z.number().int().min(1).max(100).optional(),
            maxTokens: z.number().int().min(1).max(8192).optional(),
          })
          .optional(),
      }),
    },
    async (args: any, _extra: any) => {
      const { imageSource, prompt, options } = args;

      if (!imageSource || (typeof imageSource === 'string' && imageSource.trim() === '')) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: 'imageSource is required', tool: 'audit_design' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }

      try {
        const { config, imageProvider } = getServices();
        const result = await audit_design({ imageSource, prompt, options }, config, imageProvider);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        void logger.error(
          { msg: 'Error executing audit_design tool', error: String(error) },
          'tools/audit_design'
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                { error: true, message: formatError(error), tool: 'audit_design' },
                null,
                2
              ),
            },
          ],
          isError: true,
        };
      }
    }
  );

  // Graceful shutdown handlers reference the local server instance
  const shutdown = async () => {
    console.error('Shutting down MCP server...');
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  try {
    const transport = new StdioServerTransport();
    await server.connect(transport);
    await logger.info('AI Vision MCP Server started successfully', 'server');
  } catch (error) {
    console.error('Failed to start MCP server:', error);
    process.exit(1);
  }
}

function formatError(error: unknown): string {
  if (error instanceof VisionError) {
    return error.provider
      ? `${error.name}: ${error.message} (Provider: ${error.provider})`
      : `${error.name}: ${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return 'An unknown error occurred';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMcpServer();
}
