#import "OllieQrScanner.h"

#import <AVFoundation/AVFoundation.h>
#import <QuartzCore/QuartzCore.h>
#import <UIKit/UIKit.h>

static const int32_t kOllieQrStatusScanned = 0;
static const int32_t kOllieQrStatusCancelled = 1;
static const int32_t kOllieQrStatusPermissionDenied = 2;
static const int32_t kOllieQrStatusUnavailable = 3;

static BOOL ollie_is_pairing_uri(NSString *raw) {
    if (raw.length == 0) {
        return NO;
    }
    NSString *trimmed = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
    if (trimmed.length < 24) {
        return NO;
    }
    NSRange prefixRange = [trimmed rangeOfString:@"ollie://pair?"
                                         options:(NSCaseInsensitiveSearch | NSAnchoredSearch)];
    if (prefixRange.location == NSNotFound) {
        prefixRange = [trimmed rangeOfString:@"ollie://pair/?"
                                     options:(NSCaseInsensitiveSearch | NSAnchoredSearch)];
    }
    if (prefixRange.location == NSNotFound) {
        return NO;
    }
    return [trimmed rangeOfString:@"#s="].location != NSNotFound;
}

static UIViewController * _Nullable ollie_top_view_controller(void) {
    UIWindow *targetWindow = nil;
    UIApplication *app = [UIApplication sharedApplication];

    for (UIScene *scene in app.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) {
            continue;
        }
        UIWindowScene *windowScene = (UIWindowScene *)scene;
        BOOL isActive = (windowScene.activationState == UISceneActivationStateForegroundActive);
        for (UIWindow *window in windowScene.windows) {
            if (window.hidden || window.rootViewController == nil) {
                continue;
            }
            if (window.isKeyWindow && isActive) {
                targetWindow = window;
                break;
            }
            if (targetWindow == nil || isActive) {
                targetWindow = window;
            }
        }
        if (targetWindow != nil && isActive) {
            break;
        }
    }

    UIViewController *top = targetWindow.rootViewController;
    while (top.presentedViewController != nil && !top.presentedViewController.isBeingDismissed) {
        top = top.presentedViewController;
    }
    return top;
}

static AVCaptureDevice * _Nullable ollie_select_best_rear_camera(void) {
    NSArray<AVCaptureDeviceType> *deviceTypes = @[
        AVCaptureDeviceTypeBuiltInTripleCamera,
        AVCaptureDeviceTypeBuiltInDualWideCamera,
        AVCaptureDeviceTypeBuiltInDualCamera,
        AVCaptureDeviceTypeBuiltInWideAngleCamera,
    ];
    AVCaptureDeviceDiscoverySession *discovery =
        [AVCaptureDeviceDiscoverySession discoverySessionWithDeviceTypes:deviceTypes
                                                               mediaType:AVMediaTypeVideo
                                                                position:AVCaptureDevicePositionBack];
    AVCaptureDevice *device = discovery.devices.firstObject;
    if (device == nil) {
        device = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    }
    return device;
}

@interface OllieQrScannerViewController : UIViewController <AVCaptureMetadataOutputObjectsDelegate>

@property (nonatomic, assign) void *callbackCtx;
@property (nonatomic, assign) OllieQrScanCallback callbackFn;
@property (nonatomic, assign) BOOL callbackDelivered;
@property (nonatomic, assign) BOOL scanLocked;
@property (nonatomic, assign) BOOL torchEnabled;
@property (nonatomic, assign) CFTimeInterval lastInvalidHintTime;
@property (nonatomic, assign) int32_t pendingStatus;
@property (nonatomic, copy, nullable) NSString *pendingPayload;
@property (nonatomic, assign) BOOL programmaticDismiss;

@property (nonatomic, strong) dispatch_queue_t sessionQueue;
@property (nonatomic, strong, nullable) AVCaptureSession *captureSession;
@property (nonatomic, strong, nullable) AVCaptureDevice *captureDevice;
@property (nonatomic, strong, nullable) AVCaptureVideoPreviewLayer *previewLayer;

@property (nonatomic, strong) UIView *previewContainer;
@property (nonatomic, strong) CAShapeLayer *dimMaskLayer;
@property (nonatomic, strong) CAShapeLayer *cornerLayer;
@property (nonatomic, strong) CAGradientLayer *scanLineLayer;
@property (nonatomic, strong) UIButton *closeButton;
@property (nonatomic, strong) UIButton *torchButton;
@property (nonatomic, strong) UILabel *titleLabel;
@property (nonatomic, strong) UILabel *hintLabel;
@property (nonatomic, strong) UIView *statusPillView;
@property (nonatomic, strong) UILabel *statusPillLabel;
@property (nonatomic, strong) UIView *focusRingView;

- (instancetype)initWithContext:(void *)ctx callback:(OllieQrScanCallback)callback;

@end

@implementation OllieQrScannerViewController

- (instancetype)initWithContext:(void *)ctx callback:(OllieQrScanCallback)callback {
    self = [super initWithNibName:nil bundle:nil];
    if (self != nil) {
        _callbackCtx = ctx;
        _callbackFn = callback;
        _callbackDelivered = NO;
        _scanLocked = NO;
        _torchEnabled = NO;
        _lastInvalidHintTime = 0;
        _pendingStatus = kOllieQrStatusCancelled;
        _pendingPayload = nil;
        _programmaticDismiss = NO;
        _sessionQueue = dispatch_queue_create("dev.ollie.mobile.qr.session", DISPATCH_QUEUE_SERIAL);
        self.modalPresentationStyle = UIModalPresentationFullScreen;
        self.modalTransitionStyle = UIModalTransitionStyleCoverVertical;
    }
    return self;
}

- (void)dealloc {
    [self setTorchActive:NO];
    AVCaptureSession *session = _captureSession;
    if (session != nil && session.isRunning) {
        [session stopRunning];
    }
    [self deliverPendingResult];
}

- (UIStatusBarStyle)preferredStatusBarStyle {
    return UIStatusBarStyleLightContent;
}

- (void)deliverPendingResult {
    [self deliverStatus:self.pendingStatus payload:self.pendingPayload];
}

- (void)finishAndDismissWithStatus:(int32_t)status payload:(NSString * _Nullable)payload {
    self.pendingStatus = status;
    self.pendingPayload = payload;
    self.programmaticDismiss = YES;
    [self stopCaptureSession];
    [self dismissViewControllerAnimated:YES completion:^{
        [self deliverPendingResult];
    }];
}

- (void)deliverStatus:(int32_t)status payload:(NSString * _Nullable)payload {
    if (self.callbackDelivered) {
        return;
    }
    self.callbackDelivered = YES;
    OllieQrScanCallback fn = self.callbackFn;
    void *ctx = self.callbackCtx;
    self.callbackFn = NULL;
    self.callbackCtx = NULL;
    if (fn != NULL) {
        const char *utf8 = (payload != nil) ? payload.UTF8String : NULL;
        fn(ctx, status, utf8);
    }
}

- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = [UIColor blackColor];

    [self setupOverlayViews];
    [self configureAndStartCaptureSession];
}

- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    self.previewContainer.frame = self.view.bounds;
    if (self.previewLayer != nil) {
        self.previewLayer.frame = self.previewContainer.bounds;
        [self updatePreviewOrientation];
    }
    [self updateReticleGeometry];
}

- (void)viewDidDisappear:(BOOL)animated {
    [super viewDidDisappear:animated];
    // UIKit calls viewDidDisappear BEFORE dismissViewControllerAnimated:completion:.
    // Only deliver from here on external/interactive dismissal so a programmatic scan/error
    // dismiss delivers its real status & payload cleanly in the completion handler.
    if ((self.isBeingDismissed || self.isMovingFromParentViewController) && !self.programmaticDismiss) {
        [self stopCaptureSession];
        [self deliverPendingResult];
    }
}

- (void)setupOverlayViews {
    self.previewContainer = [[UIView alloc] initWithFrame:self.view.bounds];
    self.previewContainer.backgroundColor = [UIColor blackColor];
    self.previewContainer.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    [self.view addSubview:self.previewContainer];

    UITapGestureRecognizer *tapFocus =
        [[UITapGestureRecognizer alloc] initWithTarget:self action:@selector(handleTapToFocus:)];
    [self.previewContainer addGestureRecognizer:tapFocus];

    // Translucent dark vignette outside the central square cutout.
    self.dimMaskLayer = [CAShapeLayer layer];
    self.dimMaskLayer.fillRule = kCAFillRuleEvenOdd;
    self.dimMaskLayer.fillColor = [[UIColor colorWithWhite:0.04 alpha:0.62] CGColor];
    [self.view.layer addSublayer:self.dimMaskLayer];

    // Ollie Cobalt corner brackets around the viewfinder cutout.
    self.cornerLayer = [CAShapeLayer layer];
    self.cornerLayer.fillColor = [UIColor clearColor].CGColor;
    self.cornerLayer.strokeColor = [UIColor colorWithRed:0.231 green:0.510 blue:0.965 alpha:1.0].CGColor;
    self.cornerLayer.lineWidth = 4.0;
    self.cornerLayer.lineCap = kCALineCapRound;
    self.cornerLayer.lineJoin = kCALineJoinRound;
    [self.view.layer addSublayer:self.cornerLayer];

    // Smooth cobalt scan sweep line.
    self.scanLineLayer = [CAGradientLayer layer];
    self.scanLineLayer.startPoint = CGPointMake(0.0, 0.5);
    self.scanLineLayer.endPoint = CGPointMake(1.0, 0.5);
    UIColor *clearCobalt = [UIColor colorWithRed:0.231 green:0.510 blue:0.965 alpha:0.0];
    UIColor *brightCobalt = [UIColor colorWithRed:0.376 green:0.647 blue:0.980 alpha:0.95];
    self.scanLineLayer.colors = @[
        (id)clearCobalt.CGColor,
        (id)brightCobalt.CGColor,
        (id)clearCobalt.CGColor,
    ];
    self.scanLineLayer.cornerRadius = 1.5;
    [self.view.layer addSublayer:self.scanLineLayer];

    // Focus indicator ring (hidden until user taps).
    self.focusRingView = [[UIView alloc] initWithFrame:CGRectMake(0, 0, 68, 68)];
    self.focusRingView.layer.cornerRadius = 34.0;
    self.focusRingView.layer.borderWidth = 2.0;
    self.focusRingView.layer.borderColor = [UIColor colorWithRed:0.376 green:0.647 blue:0.980 alpha:0.95].CGColor;
    self.focusRingView.alpha = 0.0;
    self.focusRingView.userInteractionEnabled = NO;
    [self.view addSubview:self.focusRingView];

    // Top bar controls respecting Dynamic Island / safe area.
    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;

    self.closeButton = [self makeCircleButtonWithSymbol:@"xmark"
                                           fallbackText:@"取消"
                                                 action:@selector(handleCancelTap:)];
    self.closeButton.accessibilityLabel = @"取消扫码";
    [self.view addSubview:self.closeButton];

    self.torchButton = [self makeCircleButtonWithSymbol:@"flashlight.off.fill"
                                           fallbackText:@"灯"
                                                 action:@selector(handleTorchTap:)];
    self.torchButton.accessibilityLabel = @"切换手电筒";
    self.torchButton.hidden = YES;
    [self.view addSubview:self.torchButton];

    self.titleLabel = [[UILabel alloc] init];
    self.titleLabel.translatesAutoresizingMaskIntoConstraints = NO;
    self.titleLabel.text = @"扫码连接桌面";
    self.titleLabel.textColor = [UIColor whiteColor];
    self.titleLabel.font = [UIFont systemFontOfSize:17.0 weight:UIFontWeightSemibold];
    self.titleLabel.textAlignment = NSTextAlignmentCenter;
    [self.view addSubview:self.titleLabel];

    self.hintLabel = [[UILabel alloc] init];
    self.hintLabel.translatesAutoresizingMaskIntoConstraints = NO;
    self.hintLabel.text = @"对准 Mac / 桌面 Ollie「设置 → 远程控制」中的配对二维码";
    self.hintLabel.textColor = [UIColor colorWithWhite:1.0 alpha:0.90];
    self.hintLabel.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightMedium];
    self.hintLabel.textAlignment = NSTextAlignmentCenter;
    self.hintLabel.numberOfLines = 2;
    [self.view addSubview:self.hintLabel];

    self.statusPillView = [[UIView alloc] init];
    self.statusPillView.translatesAutoresizingMaskIntoConstraints = NO;
    self.statusPillView.backgroundColor = [UIColor colorWithWhite:0.08 alpha:0.78];
    self.statusPillView.layer.cornerRadius = 18.0;
    self.statusPillView.layer.borderWidth = 1.0;
    self.statusPillView.layer.borderColor = [UIColor colorWithWhite:1.0 alpha:0.16].CGColor;
    self.statusPillView.alpha = 0.0;
    [self.view addSubview:self.statusPillView];

    self.statusPillLabel = [[UILabel alloc] init];
    self.statusPillLabel.translatesAutoresizingMaskIntoConstraints = NO;
    self.statusPillLabel.textColor = [UIColor whiteColor];
    self.statusPillLabel.font = [UIFont systemFontOfSize:13.0 weight:UIFontWeightMedium];
    self.statusPillLabel.textAlignment = NSTextAlignmentCenter;
    self.statusPillLabel.numberOfLines = 2;
    [self.statusPillView addSubview:self.statusPillLabel];

    [NSLayoutConstraint activateConstraints:@[
        [self.closeButton.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:16.0],
        [self.closeButton.topAnchor constraintEqualToAnchor:safe.topAnchor constant:12.0],
        [self.closeButton.widthAnchor constraintEqualToConstant:44.0],
        [self.closeButton.heightAnchor constraintEqualToConstant:44.0],

        [self.torchButton.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-16.0],
        [self.torchButton.topAnchor constraintEqualToAnchor:safe.topAnchor constant:12.0],
        [self.torchButton.widthAnchor constraintEqualToConstant:44.0],
        [self.torchButton.heightAnchor constraintEqualToConstant:44.0],

        [self.titleLabel.centerYAnchor constraintEqualToAnchor:self.closeButton.centerYAnchor],
        [self.titleLabel.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.titleLabel.leadingAnchor constraintGreaterThanOrEqualToAnchor:self.closeButton.trailingAnchor constant:8.0],
        [self.titleLabel.trailingAnchor constraintLessThanOrEqualToAnchor:self.torchButton.leadingAnchor constant:-8.0],

        [self.hintLabel.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:28.0],
        [self.hintLabel.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-28.0],
        [self.hintLabel.bottomAnchor constraintEqualToAnchor:self.statusPillView.topAnchor constant:-14.0],

        [self.statusPillView.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.statusPillView.leadingAnchor constraintGreaterThanOrEqualToAnchor:safe.leadingAnchor constant:20.0],
        [self.statusPillView.trailingAnchor constraintLessThanOrEqualToAnchor:safe.trailingAnchor constant:-20.0],
        [self.statusPillView.bottomAnchor constraintEqualToAnchor:safe.bottomAnchor constant:-28.0],

        [self.statusPillLabel.topAnchor constraintEqualToAnchor:self.statusPillView.topAnchor constant:8.0],
        [self.statusPillLabel.bottomAnchor constraintEqualToAnchor:self.statusPillView.bottomAnchor constant:-8.0],
        [self.statusPillLabel.leadingAnchor constraintEqualToAnchor:self.statusPillView.leadingAnchor constant:16.0],
        [self.statusPillLabel.trailingAnchor constraintEqualToAnchor:self.statusPillView.trailingAnchor constant:-16.0],
    ]];
}

- (UIButton *)makeCircleButtonWithSymbol:(NSString *)symbolName
                            fallbackText:(NSString *)fallbackText
                                  action:(SEL)action {
    UIButton *button = [UIButton buttonWithType:UIButtonTypeSystem];
    button.translatesAutoresizingMaskIntoConstraints = NO;
    button.backgroundColor = [UIColor colorWithWhite:0.08 alpha:0.64];
    button.tintColor = [UIColor whiteColor];
    button.layer.cornerRadius = 22.0;
    button.layer.borderWidth = 1.0;
    button.layer.borderColor = [UIColor colorWithWhite:1.0 alpha:0.18].CGColor;

    UIImageSymbolConfiguration *cfg =
        [UIImageSymbolConfiguration configurationWithPointSize:16.0 weight:UIImageSymbolWeightSemibold];
    UIImage *icon = [UIImage systemImageNamed:symbolName withConfiguration:cfg];
    if (icon != nil) {
        [button setImage:icon forState:UIControlStateNormal];
    } else {
        [button setTitle:fallbackText forState:UIControlStateNormal];
        button.titleLabel.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightSemibold];
    }
    [button addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    return button;
}

- (CGRect)reticleRect {
    CGRect bounds = self.view.bounds;
    CGFloat minDim = MIN(bounds.size.width, bounds.size.height);
    CGFloat side = floor(MIN(MAX(minDim * 0.68, 220.0), 286.0));
    CGFloat x = floor((bounds.size.width - side) * 0.5);
    CGFloat y = floor((bounds.size.height - side) * 0.44);
    return CGRectMake(x, y, side, side);
}

- (void)updateReticleGeometry {
    CGRect bounds = self.view.bounds;
    if (CGRectIsEmpty(bounds)) {
        return;
    }
    CGRect box = [self reticleRect];
    CGFloat radius = 18.0;

    UIBezierPath *maskPath = [UIBezierPath bezierPathWithRect:bounds];
    UIBezierPath *cutout = [UIBezierPath bezierPathWithRoundedRect:box cornerRadius:radius];
    [maskPath appendPath:cutout];
    self.dimMaskLayer.frame = bounds;
    self.dimMaskLayer.path = maskPath.CGPath;

    CGFloat arm = 28.0;
    CGFloat minX = CGRectGetMinX(box);
    CGFloat maxX = CGRectGetMaxX(box);
    CGFloat minY = CGRectGetMinY(box);
    CGFloat maxY = CGRectGetMaxY(box);

    UIBezierPath *corners = [UIBezierPath bezierPath];
    // Top-left
    [corners moveToPoint:CGPointMake(minX, minY + arm)];
    [corners addLineToPoint:CGPointMake(minX, minY + radius)];
    [corners addArcWithCenter:CGPointMake(minX + radius, minY + radius)
                       radius:radius
                   startAngle:(CGFloat)M_PI
                     endAngle:(CGFloat)(M_PI * 1.5)
                    clockwise:YES];
    [corners addLineToPoint:CGPointMake(minX + arm, minY)];

    // Top-right
    [corners moveToPoint:CGPointMake(maxX - arm, minY)];
    [corners addLineToPoint:CGPointMake(maxX - radius, minY)];
    [corners addArcWithCenter:CGPointMake(maxX - radius, minY + radius)
                       radius:radius
                   startAngle:(CGFloat)(M_PI * 1.5)
                     endAngle:0.0
                    clockwise:YES];
    [corners addLineToPoint:CGPointMake(maxX, minY + arm)];

    // Bottom-right
    [corners moveToPoint:CGPointMake(maxX, maxY - arm)];
    [corners addLineToPoint:CGPointMake(maxX, maxY - radius)];
    [corners addArcWithCenter:CGPointMake(maxX - radius, maxY - radius)
                       radius:radius
                   startAngle:0.0
                     endAngle:(CGFloat)M_PI_2
                    clockwise:YES];
    [corners addLineToPoint:CGPointMake(maxX - arm, maxY)];

    // Bottom-left
    [corners moveToPoint:CGPointMake(minX + arm, maxY)];
    [corners addLineToPoint:CGPointMake(minX + radius, maxY)];
    [corners addArcWithCenter:CGPointMake(minX + radius, maxY - radius)
                       radius:radius
                   startAngle:(CGFloat)M_PI_2
                     endAngle:(CGFloat)M_PI
                    clockwise:YES];
    [corners addLineToPoint:CGPointMake(minX, maxY - arm)];

    self.cornerLayer.frame = bounds;
    self.cornerLayer.path = corners.CGPath;

    // Animated scan laser sweep inside reticle.
    CGFloat inset = 14.0;
    CGFloat lineWidth = box.size.width - inset * 2.0;
    self.scanLineLayer.frame = CGRectMake(minX + inset, minY + inset, lineWidth, 2.5);
    [self.scanLineLayer removeAnimationForKey:@"ollieScanSweep"];
    if (!self.scanLocked) {
        CABasicAnimation *sweep = [CABasicAnimation animationWithKeyPath:@"position.y"];
        sweep.fromValue = @(minY + inset);
        sweep.toValue = @(maxY - inset);
        sweep.duration = 2.0;
        sweep.autoreverses = YES;
        sweep.repeatCount = HUGE_VALF;
        sweep.timingFunction = [CAMediaTimingFunction functionWithName:kCAMediaTimingFunctionEaseInEaseOut];
        [self.scanLineLayer addAnimation:sweep forKey:@"ollieScanSweep"];
    }
}

- (void)updatePreviewOrientation {
    AVCaptureConnection *conn = self.previewLayer.connection;
    if (conn == nil) {
        return;
    }
    UIInterfaceOrientation iface = UIInterfaceOrientationPortrait;
    UIWindowScene *scene = self.view.window.windowScene;
    if (scene != nil) {
        if (@available(iOS 26.0, *)) {
            iface = scene.effectiveGeometry.interfaceOrientation;
        } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
            iface = scene.interfaceOrientation;
#pragma clang diagnostic pop
        }
    }

    if (@available(iOS 17.0, *)) {
        CGFloat angle = 90.0;
        switch (iface) {
            case UIInterfaceOrientationPortrait:
                angle = 90.0;
                break;
            case UIInterfaceOrientationPortraitUpsideDown:
                angle = 270.0;
                break;
            case UIInterfaceOrientationLandscapeLeft:
                angle = 180.0;
                break;
            case UIInterfaceOrientationLandscapeRight:
                angle = 0.0;
                break;
            case UIInterfaceOrientationUnknown:
            default:
                angle = 90.0;
                break;
        }
        if ([conn isVideoRotationAngleSupported:angle]) {
            conn.videoRotationAngle = angle;
        }
    } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        if (conn.isVideoOrientationSupported) {
            switch (iface) {
                case UIInterfaceOrientationPortrait:
                    conn.videoOrientation = AVCaptureVideoOrientationPortrait;
                    break;
                case UIInterfaceOrientationPortraitUpsideDown:
                    conn.videoOrientation = AVCaptureVideoOrientationPortraitUpsideDown;
                    break;
                case UIInterfaceOrientationLandscapeLeft:
                    conn.videoOrientation = AVCaptureVideoOrientationLandscapeLeft;
                    break;
                case UIInterfaceOrientationLandscapeRight:
                    conn.videoOrientation = AVCaptureVideoOrientationLandscapeRight;
                    break;
                case UIInterfaceOrientationUnknown:
                default:
                    conn.videoOrientation = AVCaptureVideoOrientationPortrait;
                    break;
            }
        }
#pragma clang diagnostic pop
    }
}

- (void)configureAndStartCaptureSession {
    __weak typeof(self) weakSelf = self;
    dispatch_async(self.sessionQueue, ^{
        __strong typeof(weakSelf) strongSelf = weakSelf;
        if (strongSelf == nil) {
            return;
        }

        AVCaptureDevice *device = ollie_select_best_rear_camera();
        if (device == nil) {
            [strongSelf failWithStatus:kOllieQrStatusUnavailable
                               message:@"当前设备未检测到可用摄像头"];
            return;
        }

        NSError *inputError = nil;
        AVCaptureDeviceInput *input = [AVCaptureDeviceInput deviceInputWithDevice:device error:&inputError];
        if (input == nil) {
            NSString *msg = inputError.localizedDescription ?: @"无法打开摄像头输入";
            [strongSelf failWithStatus:kOllieQrStatusUnavailable message:msg];
            return;
        }

        AVCaptureSession *session = [[AVCaptureSession alloc] init];
        [session beginConfiguration];
        if ([session canSetSessionPreset:AVCaptureSessionPresetHigh]) {
            session.sessionPreset = AVCaptureSessionPresetHigh;
        }

        if (![session canAddInput:input]) {
            [session commitConfiguration];
            [strongSelf failWithStatus:kOllieQrStatusUnavailable
                               message:@"无法挂载摄像头输入源"];
            return;
        }
        [session addInput:input];

        AVCaptureMetadataOutput *output = [[AVCaptureMetadataOutput alloc] init];
        if (![session canAddOutput:output]) {
            [session commitConfiguration];
            [strongSelf failWithStatus:kOllieQrStatusUnavailable
                               message:@"无法初始化二维码识别管线"];
            return;
        }
        [session addOutput:output];
        [output setMetadataObjectsDelegate:strongSelf queue:dispatch_get_main_queue()];
        if (![output.availableMetadataObjectTypes containsObject:AVMetadataObjectTypeQRCode]) {
            [session commitConfiguration];
            [strongSelf failWithStatus:kOllieQrStatusUnavailable
                               message:@"当前摄像头不支持二维码识别"];
            return;
        }
        output.metadataObjectTypes = @[AVMetadataObjectTypeQRCode];

        // Configure continuous autofocus, near-range macro preference, and 1x framing on multi-lens iPhones.
        NSError *configError = nil;
        if ([device lockForConfiguration:&configError]) {
            if ([device isFocusModeSupported:AVCaptureFocusModeContinuousAutoFocus]) {
                device.focusMode = AVCaptureFocusModeContinuousAutoFocus;
            }
            if (device.isAutoFocusRangeRestrictionSupported) {
                device.autoFocusRangeRestriction = AVCaptureAutoFocusRangeRestrictionNear;
            }
            if ([device isExposureModeSupported:AVCaptureExposureModeContinuousAutoExposure]) {
                device.exposureMode = AVCaptureExposureModeContinuousAutoExposure;
            }
            NSNumber *firstSwitchOver = device.virtualDeviceSwitchOverVideoZoomFactors.firstObject;
            if (firstSwitchOver != nil) {
                CGFloat targetZoom = (CGFloat)firstSwitchOver.doubleValue;
                CGFloat clamped = MIN(MAX(targetZoom, device.minAvailableVideoZoomFactor),
                                      device.maxAvailableVideoZoomFactor);
                device.videoZoomFactor = clamped;
            }
            [device unlockForConfiguration];
        }

        [session commitConfiguration];

        strongSelf.captureDevice = device;
        strongSelf.captureSession = session;

        BOOL supportsTorch = device.hasTorch;
        dispatch_async(dispatch_get_main_queue(), ^{
            AVCaptureVideoPreviewLayer *layer = [AVCaptureVideoPreviewLayer layerWithSession:session];
            layer.videoGravity = AVLayerVideoGravityResizeAspectFill;
            layer.frame = strongSelf.previewContainer.bounds;
            [strongSelf.previewContainer.layer addSublayer:layer];
            strongSelf.previewLayer = layer;
            [strongSelf updatePreviewOrientation];
            strongSelf.torchButton.hidden = !supportsTorch;
        });

        [session startRunning];
    });
}

- (void)stopCaptureSession {
    [self setTorchActive:NO];
    AVCaptureSession *session = self.captureSession;
    if (session == nil) {
        return;
    }
    dispatch_async(self.sessionQueue, ^{
        if (session.isRunning) {
            [session stopRunning];
        }
    });
}

- (void)failWithStatus:(int32_t)status message:(NSString *)message {
    dispatch_async(dispatch_get_main_queue(), ^{
        [self finishAndDismissWithStatus:status payload:message];
    });
}

- (void)showStatusPillText:(NSString *)text accentGreen:(BOOL)accentGreen {
    self.statusPillLabel.text = text;
    if (accentGreen) {
        self.statusPillView.backgroundColor = [UIColor colorWithRed:0.086 green:0.639 blue:0.290 alpha:0.92];
        self.statusPillView.layer.borderColor = [UIColor colorWithRed:0.525 green:0.937 blue:0.675 alpha:0.65].CGColor;
    } else {
        self.statusPillView.backgroundColor = [UIColor colorWithWhite:0.08 alpha:0.82];
        self.statusPillView.layer.borderColor = [UIColor colorWithWhite:1.0 alpha:0.18].CGColor;
    }
    [UIView animateWithDuration:0.18 animations:^{
        self.statusPillView.alpha = 1.0;
    }];
}

- (void)setTorchActive:(BOOL)active {
    AVCaptureDevice *device = self.captureDevice;
    if (device == nil || !device.hasTorch) {
        self.torchEnabled = NO;
        return;
    }
    NSError *err = nil;
    if ([device lockForConfiguration:&err]) {
        if (active && [device isTorchModeSupported:AVCaptureTorchModeOn]) {
            [device setTorchModeOnWithLevel:AVCaptureMaxAvailableTorchLevel error:nil];
            self.torchEnabled = YES;
        } else if ([device isTorchModeSupported:AVCaptureTorchModeOff]) {
            device.torchMode = AVCaptureTorchModeOff;
            self.torchEnabled = NO;
        }
        [device unlockForConfiguration];
    }
}

- (void)handleCancelTap:(id)sender {
    (void)sender;
    [self finishAndDismissWithStatus:kOllieQrStatusCancelled payload:nil];
}

- (void)handleTorchTap:(id)sender {
    (void)sender;
    BOOL next = !self.torchEnabled;
    [self setTorchActive:next];
    BOOL active = self.torchEnabled;
    UIImageSymbolConfiguration *cfg =
        [UIImageSymbolConfiguration configurationWithPointSize:16.0 weight:UIImageSymbolWeightSemibold];
    NSString *symbol = active ? @"flashlight.on.fill" : @"flashlight.off.fill";
    UIImage *icon = [UIImage systemImageNamed:symbol withConfiguration:cfg];
    if (icon != nil) {
        [self.torchButton setImage:icon forState:UIControlStateNormal];
    }
    self.torchButton.backgroundColor = active
        ? [UIColor colorWithRed:0.231 green:0.510 blue:0.965 alpha:0.90]
        : [UIColor colorWithWhite:0.08 alpha:0.64];
}

- (void)handleTapToFocus:(UITapGestureRecognizer *)gesture {
    if (self.previewLayer == nil || self.captureDevice == nil) {
        return;
    }
    CGPoint viewPt = [gesture locationInView:self.previewContainer];
    CGPoint devicePt = [self.previewLayer captureDevicePointOfInterestForPoint:viewPt];

    AVCaptureDevice *device = self.captureDevice;
    dispatch_async(self.sessionQueue, ^{
        NSError *err = nil;
        if ([device lockForConfiguration:&err]) {
            if (device.isFocusPointOfInterestSupported &&
                [device isFocusModeSupported:AVCaptureFocusModeContinuousAutoFocus]) {
                device.focusPointOfInterest = devicePt;
                device.focusMode = AVCaptureFocusModeContinuousAutoFocus;
            }
            if (device.isExposurePointOfInterestSupported &&
                [device isExposureModeSupported:AVCaptureExposureModeContinuousAutoExposure]) {
                device.exposurePointOfInterest = devicePt;
                device.exposureMode = AVCaptureExposureModeContinuousAutoExposure;
            }
            [device unlockForConfiguration];
        }
    });

    self.focusRingView.center = viewPt;
    self.focusRingView.transform = CGAffineTransformMakeScale(1.35, 1.35);
    self.focusRingView.alpha = 1.0;
    [UIView animateWithDuration:0.22 animations:^{
        self.focusRingView.transform = CGAffineTransformIdentity;
    } completion:^(BOOL finished) {
        (void)finished;
        [UIView animateWithDuration:0.35 delay:0.35 options:0 animations:^{
            self.focusRingView.alpha = 0.0;
        } completion:nil];
    }];
}

#pragma mark - AVCaptureMetadataOutputObjectsDelegate

- (void)captureOutput:(AVCaptureOutput *)output
didOutputMetadataObjects:(NSArray<__kindof AVMetadataObject *> *)metadataObjects
       fromConnection:(AVCaptureConnection *)connection {
    (void)output;
    (void)connection;
    if (self.scanLocked || metadataObjects.count == 0) {
        return;
    }

    NSString *nonOllieSample = nil;
    for (AVMetadataObject *obj in metadataObjects) {
        if (![obj isKindOfClass:[AVMetadataMachineReadableCodeObject class]]) {
            continue;
        }
        AVMetadataMachineReadableCodeObject *codeObj = (AVMetadataMachineReadableCodeObject *)obj;
        if (![codeObj.type isEqualToString:AVMetadataObjectTypeQRCode]) {
            continue;
        }
        NSString *raw = codeObj.stringValue;
        if (raw.length == 0) {
            continue;
        }
        NSString *trimmed = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        if (ollie_is_pairing_uri(trimmed)) {
            self.scanLocked = YES;
            self.pendingStatus = kOllieQrStatusScanned;
            self.pendingPayload = trimmed;
            [self stopCaptureSession];

            UINotificationFeedbackGenerator *haptic = [[UINotificationFeedbackGenerator alloc] init];
            [haptic notificationOccurred:UINotificationFeedbackTypeSuccess];

            self.cornerLayer.strokeColor = [UIColor colorWithRed:0.133 green:0.773 blue:0.369 alpha:1.0].CGColor;
            [self.scanLineLayer removeAnimationForKey:@"ollieScanSweep"];
            self.scanLineLayer.opacity = 0.0;
            [self showStatusPillText:@"已识别配对码，正在加密连接…" accentGreen:YES];

            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(180 * NSEC_PER_MSEC)),
                           dispatch_get_main_queue(), ^{
                [self finishAndDismissWithStatus:kOllieQrStatusScanned payload:trimmed];
            });
            return;
        }
        nonOllieSample = trimmed;
    }

    if (nonOllieSample != nil) {
        CFTimeInterval now = CACurrentMediaTime();
        if (now - self.lastInvalidHintTime > 1.2) {
            self.lastInvalidHintTime = now;
            UINotificationFeedbackGenerator *haptic = [[UINotificationFeedbackGenerator alloc] init];
            [haptic notificationOccurred:UINotificationFeedbackTypeWarning];
            [self showStatusPillText:@"请扫描桌面 Ollie「远程控制」中的配对二维码" accentGreen:NO];
        }
    }
}

@end

static void ollie_present_scanner_on_main(void *ctx, OllieQrScanCallback callback) {
    UIViewController *presenter = ollie_top_view_controller();
    if (presenter == nil) {
        if (callback != NULL) {
            callback(ctx, kOllieQrStatusUnavailable, "无法定位当前界面窗口");
        }
        return;
    }
    OllieQrScannerViewController *vc =
        [[OllieQrScannerViewController alloc] initWithContext:ctx callback:callback];
    [presenter presentViewController:vc animated:YES completion:nil];
}

extern "C" __attribute__((visibility("default"), used))
void ollie_ios_present_qr_scanner(void *ctx, OllieQrScanCallback callback) {
    dispatch_async(dispatch_get_main_queue(), ^{
        AVAuthorizationStatus auth = [AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
        switch (auth) {
            case AVAuthorizationStatusAuthorized:
                ollie_present_scanner_on_main(ctx, callback);
                break;
            case AVAuthorizationStatusNotDetermined:
                [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL granted) {
                    dispatch_async(dispatch_get_main_queue(), ^{
                        if (granted) {
                            ollie_present_scanner_on_main(ctx, callback);
                        } else if (callback != NULL) {
                            callback(ctx, kOllieQrStatusPermissionDenied,
                                     "相机权限未开启，请在 iPhone「设置 → Ollie Mobile → 相机」中允许访问");
                        }
                    });
                }];
                break;
            case AVAuthorizationStatusDenied:
            case AVAuthorizationStatusRestricted:
            default:
                if (callback != NULL) {
                    callback(ctx, kOllieQrStatusPermissionDenied,
                             "相机权限被拒绝，请在 iPhone「设置 → Ollie Mobile → 相机」中允许访问");
                }
                break;
        }
    });
}
