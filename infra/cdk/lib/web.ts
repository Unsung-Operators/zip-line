import {
  CfnOutput,
  aws_cloudfront as cloudfront,
  Duration,
  Fn,
  aws_cloudfront_origins as origins,
  RemovalPolicy,
  aws_s3 as s3,
} from "aws-cdk-lib";
import { Construct } from "constructs";

/** Paths the web app sends to the API on the same origin (mirrors apps/web/server/api-proxy.ts). */
export const API_PATHS = ["/api/*", "/rpc/*", "/.well-known/*"] as const;

export interface ZiplineWebProps {
  name: string;
  account: string;
  /** HTTP API endpoint, e.g. https://abc.execute-api.us-east-1.amazonaws.com */
  httpApiEndpoint: string;
}

/**
 * The web front end on a private S3 bucket behind CloudFront (origin access control). The app
 * keeps calling the API same-origin, so CloudFront routes API paths to API Gateway and no web
 * code changes; every other path falls back to index.html for SPA deep links.
 * Files are uploaded by the deploy workflow (`scripts/publish-web.sh`) with cache headers:
 * hashed assets immutable for a year, everything else no-cache.
 */
export class ZiplineWeb extends Construct {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: ZiplineWebProps) {
    super(scope, id);
    this.bucket = new s3.Bucket(this, "Bucket", {
      bucketName: `${props.name}-web-${props.account}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // SPA fallback only for page navigations, so missing assets and API errors stay real 404s.
    const spaFallback = new cloudfront.Function(this, "SpaFallback", {
      functionName: `${props.name}-web-spa`,
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(
        `function handler(event) {
  var r = event.request;
  var last = r.uri.split("/").pop();
  if (last.indexOf(".") === -1) r.uri = "/index.html";
  return r;
}`,
      ),
    });

    const apiHost = Fn.select(2, Fn.split("/", props.httpApiEndpoint));
    const apiOrigin = new origins.HttpOrigin(apiHost, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
    });
    const apiBehavior: cloudfront.BehaviorOptions = {
      origin: apiOrigin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    };

    this.distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: `${props.name} web`,
      defaultRootObject: "index.html",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(this.bucket, {
          originAccessControl: new cloudfront.S3OriginAccessControl(this, "OriginAccessControl", {
            originAccessControlName: `${props.name}-web-oac`,
          }),
        }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        // Honour the Cache-Control set on each object at upload.
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        compress: true,
        functionAssociations: [
          { function: spaFallback, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors: Object.fromEntries(API_PATHS.map((p) => [p, apiBehavior])),
      errorResponses: [
        {
          httpStatus: 403,
          responseHttpStatus: 404,
          responsePagePath: "/index.html",
          ttl: Duration.seconds(10),
        },
      ],
    });

    new CfnOutput(this, "WebBucket", { value: this.bucket.bucketName });
    new CfnOutput(this, "WebDistributionId", { value: this.distribution.distributionId });
    new CfnOutput(this, "WebUrl", { value: `https://${this.distribution.distributionDomainName}` });
  }
}
