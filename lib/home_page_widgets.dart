part of 'home_page.dart';

// ===================================================================
// COLLAPSING HEADER DELEGATE
// Gives the builder a number `t` from 0 (open) to 1 (collapsed).
// Used with pinned + floating: it stays on top, shrinks while scrolling
// down and opens again as soon as the user scrolls up.
// ===================================================================

class _HomeHeaderDelegate extends SliverPersistentHeaderDelegate {
  final double minH;
  final double maxH;
  final Widget Function(double t) builder;

  _HomeHeaderDelegate({
    required this.minH,
    required this.maxH,
    required this.builder,
  });

  @override
  double get minExtent => minH;

  @override
  double get maxExtent => maxH;

  @override
  Widget build(
    BuildContext context,
    double shrinkOffset,
    bool overlapsContent,
  ) {
    final range = maxH - minH;

    final t = range <= 0
        ? 1.0
        : (shrinkOffset / range).clamp(0.0, 1.0).toDouble();

    return builder(t);
  }

  @override
  bool shouldRebuild(covariant _HomeHeaderDelegate oldDelegate) => true;
}

// ===================================================================
// SMALL AD IN THE HEADER (right of "Get Coupon" / "Play & Earn")
// Admin can control it from Firestore: settings/headerAd
//   enabled: true/false, text: "Free Delivery", imageUrl: "https://..."
// Without that document a default promo is shown.
// ===================================================================

class _HeaderAd extends StatefulWidget {
  const _HeaderAd();

  @override
  State<_HeaderAd> createState() => _HeaderAdState();
}

class _HeaderAdState extends State<_HeaderAd> {
  final Stream<DocumentSnapshot<Map<String, dynamic>>> _stream =
      FirebaseFirestore.instance
          .collection('settings')
          .doc('headerAd')
          .snapshots();

  @override
  Widget build(BuildContext context) {
    return StreamBuilder<DocumentSnapshot<Map<String, dynamic>>>(
      stream: _stream,
      builder: (context, snapshot) {
        final d = snapshot.data?.data();

        if (d != null && d['enabled'] == false) {
          return const SizedBox.shrink();
        }

        final text = d?['text']?.toString().trim() ?? '';
        final imageUrl = d?['imageUrl']?.toString().trim() ?? '';

        return Container(
          height: 30,
          constraints: const BoxConstraints(maxWidth: 110),
          clipBehavior: Clip.antiAlias,
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.95),
            borderRadius: BorderRadius.circular(8),
            border: Border.all(color: Colors.yellowAccent, width: 1),
          ),
          child: imageUrl.isNotEmpty
              ? Image.network(
                  imageUrl,
                  fit: BoxFit.cover,
                  errorBuilder: (context, error, stackTrace) =>
                      const SizedBox.shrink(),
                )
              : Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      alignment: Alignment.center,
                      padding: const EdgeInsets.symmetric(horizontal: 5),
                      color: Colors.orange,
                      child: const Text(
                        'AD',
                        style: TextStyle(
                          color: Colors.white,
                          fontSize: 9,
                          fontWeight: FontWeight.w900,
                        ),
                      ),
                    ),
                    const SizedBox(width: 5),
                    Flexible(
                      child: Padding(
                        padding: const EdgeInsets.only(right: 6),
                        child: Text(
                          text.isNotEmpty ? text : 'Free Delivery',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            color: Colors.red,
                            fontSize: 10.5,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
        );
      },
    );
  }
}

// ===================================================================
// NOTIFICATION BELL
// Streams are created once (initState). The parent gives it a key with
// the user id, so it is recreated only when the user changes.
// ===================================================================

class _NotificationBell extends StatefulWidget {
  final User? user;
  final VoidCallback onPressed;

  const _NotificationBell({
    super.key,
    required this.user,
    required this.onPressed,
  });

  @override
  State<_NotificationBell> createState() => _NotificationBellState();
}

class _NotificationBellState extends State<_NotificationBell> {
  Stream<QuerySnapshot>? _notificationStream;
  Stream<QuerySnapshot>? _readStream;

  @override
  void initState() {
    super.initState();

    final user = widget.user;

    if (user != null) {
      _notificationStream = FirebaseFirestore.instance
          .collection('global_notifications')
          .where('active', isEqualTo: true)
          .snapshots();

      _readStream = FirebaseFirestore.instance
          .collection('users')
          .doc(user.uid)
          .collection('globalNotificationReads')
          .snapshots();
    }
  }

  @override
  Widget build(BuildContext context) {
    final bell = IconButton(
      icon: const Icon(Icons.notifications_outlined, color: Colors.white),
      onPressed: widget.onPressed,
    );

    if (_notificationStream == null || _readStream == null) {
      return bell;
    }

    return StreamBuilder<QuerySnapshot>(
      stream: _notificationStream,
      builder: (context, notificationSnapshot) {
        final notifications = notificationSnapshot.data?.docs ?? [];

        return StreamBuilder<QuerySnapshot>(
          stream: _readStream,
          builder: (context, readSnapshot) {
            final readIds = <String>{};

            for (final readDoc in readSnapshot.data?.docs ?? []) {
              readIds.add(readDoc.id);
            }

            int unreadCount = 0;

            for (final notification in notifications) {
              if (!readIds.contains(notification.id)) {
                unreadCount++;
              }
            }

            return Stack(
              clipBehavior: Clip.none,
              children: [
                bell,
                if (unreadCount > 0)
                  Positioned(
                    right: 4,
                    top: 4,
                    child: Container(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 4,
                        vertical: 2,
                      ),
                      constraints: const BoxConstraints(
                        minWidth: 17,
                        minHeight: 17,
                      ),
                      decoration: const BoxDecoration(
                        color: Colors.white,
                        shape: BoxShape.circle,
                      ),
                      child: Text(
                        unreadCount > 99 ? '99+' : '$unreadCount',
                        textAlign: TextAlign.center,
                        style: const TextStyle(
                          color: Colors.redAccent,
                          fontSize: 9,
                          fontWeight: FontWeight.bold,
                        ),
                      ),
                    ),
                  ),
              ],
            );
          },
        );
      },
    );
  }
}

// ===================================================================
// CART ICON WITH BADGE (own stream, created once)
// ===================================================================

class _CartNavIcon extends StatefulWidget {
  final User? user;

  const _CartNavIcon({super.key, required this.user});

  @override
  State<_CartNavIcon> createState() => _CartNavIconState();
}

class _CartNavIconState extends State<_CartNavIcon> {
  Stream<QuerySnapshot<Map<String, dynamic>>>? _cartStream;

  @override
  void initState() {
    super.initState();

    final user = widget.user;

    if (user != null) {
      _cartStream = FirebaseFirestore.instance
          .collection('users')
          .doc(user.uid)
          .collection('cart')
          .snapshots();
    }
  }

  @override
  Widget build(BuildContext context) {
    final stream = _cartStream;

    if (stream == null) {
      return const Icon(Icons.shopping_cart_outlined);
    }

    return StreamBuilder<QuerySnapshot<Map<String, dynamic>>>(
      stream: stream,
      builder: (context, snapshot) {
        int cartCount = 0;

        if (snapshot.hasData) {
          for (final doc in snapshot.data!.docs) {
            final quantity = doc.data()['quantity'];

            if (quantity is num) {
              cartCount += quantity.toInt();
            } else {
              cartCount += 1;
            }
          }
        }

        return Stack(
          clipBehavior: Clip.none,
          children: [
            const Icon(Icons.shopping_cart_outlined),
            if (cartCount > 0)
              Positioned(
                right: -9,
                top: -9,
                child: Container(
                  constraints: const BoxConstraints(
                    minWidth: 18,
                    minHeight: 18,
                  ),
                  padding: const EdgeInsets.symmetric(
                    horizontal: 4,
                    vertical: 2,
                  ),
                  decoration: const BoxDecoration(
                    color: Colors.redAccent,
                    shape: BoxShape.circle,
                  ),
                  child: Text(
                    cartCount > 99 ? '99+' : '$cartCount',
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      color: Colors.white,
                      fontSize: 9,
                      fontWeight: FontWeight.bold,
                    ),
                  ),
                ),
              ),
          ],
        );
      },
    );
  }
}

// ===================================================================
// LOADING SKELETON (shimmer cards while products load)
// ===================================================================

class _SkeletonGrid extends StatelessWidget {
  const _SkeletonGrid();

  @override
  Widget build(BuildContext context) {
    final radius = BorderRadius.circular(6);

    return GridView.builder(
      shrinkWrap: true,
      physics: const NeverScrollableScrollPhysics(),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
      gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
        crossAxisCount: 2,
        childAspectRatio: 0.70,
        crossAxisSpacing: 8,
        mainAxisSpacing: 8,
      ),
      itemCount: 6,
      itemBuilder: (context, index) {
        return Container(
          clipBehavior: Clip.antiAlias,
          decoration: BoxDecoration(
            color: Colors.white,
            borderRadius: BorderRadius.circular(14),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Expanded(child: ShimmerBox(width: double.infinity)),
              Padding(
                padding: const EdgeInsets.all(10),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    ShimmerBox(width: 110, height: 11, borderRadius: radius),
                    const SizedBox(height: 8),
                    ShimmerBox(width: 60, height: 11, borderRadius: radius),
                  ],
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}

/// Fresh Bazar logo shown in the bottom navigation bar.
class _FreshNavIcon extends StatelessWidget {
  final double size;

  const _FreshNavIcon({required this.size});

  @override
  Widget build(BuildContext context) {
    return Image.asset(
      'assets/fresh_logo.png',
      width: size,
      height: size,
      fit: BoxFit.contain,
      errorBuilder: (context, error, stackTrace) => Icon(Icons.eco, size: size),
    );
  }
}
